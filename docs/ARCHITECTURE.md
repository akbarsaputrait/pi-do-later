# pi-do-later architecture

Status: implemented for Pi `1.10.0` and OMP `19.8.6`. Terminal probes cover each host; npm-registry installation is pending publication. See [product behavior](SPEC.md) and [release decisions](DECISIONS.md).

## Boundaries

- **Schedule domain:** validate requests, normalize them, and compute due and next times from an injected clock. The bounded English parser produces the same structured request as the conversational tool, and unparsed direct time expressions may fall back to that tool. Isolate zone resolution; do not write a time-zone database.
- **Store:** read, validate, and commit one session's schedules and execution records. Own locking, schema version, occurrence claims, and history pruning.
- **Scheduler:** reconcile overdue and in-flight work for one live target, submit one occurrence, update receipts and rearm. Keep lifecycle state in the factory instance, not module globals.
- **Host entries:** one typed Pi entry and one typed OMP entry. Own lifecycle registration, context and ownership checks, timers, prompt delivery, and the tool's host schema binding. Share command dispatch, validation, configurable creation confirmation, and dialog logic; do not wrap APIs whose signatures and behavior already match.

Use one npm package with `pi.extensions` and `omp.extensions` pointing to separate built entry files under `dist/`. Keep the corresponding TypeScript entries under `src/` in the npm tarball. Build with Bun and externalize package dependencies; do not bundle host APIs. Host types are pinned development dependencies. Runtime imports are optional peers so neither host is installed as an extension dependency. The unpacked tarball has been installed with production dependencies and loaded by both test CLIs.

## Data model

Type sketches describe the stored contracts. Instants are integer UTC epoch milliseconds; wall time is a validated `HH:mm` value; weekly rules store a lowercase weekday name. IDs are opaque and persisted. `revision` detects stale edits and prevents an occurrence key from being reused after rearming. Use each document's top-level `schemaVersion`, not one per record.

```ts
type Instant = number;
type WallTime = string;
type TimeZone = string; // Validated IANA zone, including UTC.
type Weekday = "monday" | "tuesday" | "wednesday" | "thursday" | "friday" | "saturday" | "sunday";

type ScheduleDefinition =
  | { kind: "once"; at: Instant }
  | { kind: "interval"; everyMs: number; anchorAt: Instant }
  | { kind: "daily"; time: WallTime; timeZone: TimeZone }
  | { kind: "weekly"; day: Weekday; time: WallTime; timeZone: TimeZone }
  | { kind: "weekdays"; time: WallTime; timeZone: TimeZone };

type SessionTarget = {
  runtime: "pi" | "omp";
  profileDir: string;     // Canonical host agent directory.
  sessionId: string;
  sessionFile?: string;   // Recovery/display hint; may not exist yet.
  cwd: string;            // Canonical recorded working directory.
};

type ScheduledPrompt = {
  id: string;
  revision: number;
  prompt: string;
  schedule: ScheduleDefinition;
  target: SessionTarget;
  state: "enabled" | "paused" | "completed";
  createdAt: Instant;
  updatedAt: Instant;
  nextRunAt: Instant | null;
};

type ExecutionRecord = {
  id: string;             // Also used as the delivery correlation token.
  scheduleId: string;
  revision: number;
  trigger: "automatic" | "manual";
  dueAt?: Instant;        // Coalesced occurrence consumed, if any.
  attemptedAt: Instant;
  status: "submitting" | "queued" | "delivered" | "failed" | "unconfirmed";
  settledAt?: Instant;
  failure?: { code: string; message: string };
};

type SessionDocument = {
  schemaVersion: 1;
  schedules: ScheduledPrompt[];
  executions: ExecutionRecord[];
};

type SchedulerSettings = {
  schemaVersion: 1;
  defaultTimeZone?: TimeZone;
  confirmBeforeSave?: boolean; // Omitted means true.
};
```

Derive last attempt and last delivered time from the retained records; use `settledAt` for a delivered record. Keep the most recent delivered record when pruning so the manager can still show this time. Derive `Pending` from time and eligibility; it is not a fabricated attempt. The manager uses prompt preview rather than storing a duplicate title. One-times and intervals display in the configured zone or system zone with an explicit offset; their instants do not change with that display preference. Future schema versions, invalid enum values, inconsistent target keys, time values outside bounds, and malformed documents fail closed with a path and actionable error. Never replace unreadable data with an empty store.

## Storage and synchronization

Store `settings.json` and `sessions/<safe-session-key>.json` under `do-later/<runtime>/` in the active host agent directory (public `getAgentDir()` in both hosts). The filename is a filesystem-safe encoding or digest of the session ID; verify the stored identity independently of the filename. Separate runtime directories even if agent-directory overrides make two hosts share a directory. The scheduler opens only its own file; the manager enumerates the profile's files on demand. Store prompts and bounded status records, not transcripts, model output, or credentials. Use owner-only directory/file permissions where supported, redact failure details, and do not log prompt text by default. Verify session resumability before creation using the host's public session locator and evidence that the local transcript exists, not the mere presence of an allocated path.

Use a short exclusive filesystem lock per document for a read/validate/modify/write transaction, including settings writes. Recheck the latest record and revision under the lock. Write to a temporary file in the same directory, flush it, atomically rename, then sync the parent where supported before treating a claim as durable. Directory sync guarantees and local filesystem support must be checked on supported platforms. Reject unsafe store paths, and surface cross-device, permissions, or filesystem errors. Use bounded retry on lock contention; no write from a stale snapshot. Display the locked file and recovery instructions if contention persists.

An exclusive lock file created with `open(..., "wx")` is sufficient on supported local filesystems if it is **never stolen automatically**. Hold it only across the local transaction, not a dialog, host action, or model run. Clean it on normal exit through `finally`; a hard crash during the transaction can leave a lock. Recovery: stop all pi-do-later writers for that profile, preserve the JSON file, then remove only the orphaned lock using the documented path. Fail closed until then. No PID guessing, time-based lock stealing, SQLite, or network-filesystem support. The lock and the persisted claim solve different problems: the lock serializes document changes, the claim survives after the lock is released.

## Delivery protocol

1. Bind a lifecycle generation to the live runtime/profile/session/cwd. Reconcile from a detached timer and on session transitions, not inline in startup. Arm one timeout when there is work; cap sleeps so wall-clock jumps and OS sleep are rechecked. Watch the session store directory for atomic replacements to this session’s file, including updates by other processes. Close the watcher and timer on teardown. No polling other profiles.
2. Under the lock, re-read the selected schedule and claim a due occurrence before any host call. The automatic key is `(scheduleId, revision, dueAt)`. Persist a unique run ID and `submitting` record, reserving that occurrence and the session's single in-flight slot. Coalescing discards the older slots. A manual run has a unique ID and also consumes the due key when already due or when manually running a pending one-time job. Never recompute an existing claim into a new attempt after restart.
3. Recheck the generation, target, and live source immediately before sending. If it is unsafe and this process knows the call was never entered, clear the claim without consuming the occurrence. Otherwise call the host once, with `{ deliverAs: "followUp" }`, using the original prompt plus a short visible run reference. Never treat the notification or a custom transcript entry as the user message. Keep the runtime reference outside the store lock.
4. Pi's `void` is not acceptance. In OMP, resolution of explicit `followUp` reports queuing, not delivery; known rejection can report a failure, but errors with uncertain side effects cannot be retried. Observe a `message_start` for a **user** message with the exact run reference in the same session. Validate how it appears in each host's transcript before relying on that receipt. Reconcile on resume using durable transcript evidence where exposed. A timeout (initial proposal: five minutes) or crash with no evidence becomes `unconfirmed`. Keep the record and pause the job, even if the host queue later drains. A late receipt may change the record to `delivered` without resuming the job. Never downgrade an observed receipt on a later send result.
5. Settle atomically with the schedule cursor. A delivered or definitively failed one-time occurrence has no next automatic run; a recurring result computes the first original-cadence slot after settlement, skipping elapsed slots. An unconfirmed job is held for the user. Pruning must not remove an active claim or re-enable a consumed occurrence; the schedule cursor and revision are the durable boundaries. A manual retry creates a distinct record, not a replay of the automatic claim.

A successful store commit is not a host acknowledgment. A host message event is not proof the requested work completed. No transaction spans the store and the host, so the design deliberately prefers a visible uncertain result over an automatic duplicate. This applies even if the process crashed between recording intent and entering the host call.

## Runtime-specific integration

| Concern | Pi `1.10.0` | OMP `19.8.6` |
| --- | --- | --- |
| Session lifecycle | `session_start` and `session_shutdown` include replacement reasons. Tear down and invalidate the prior generation. | Rebind on `session_switch` as well as start; guard other transitions by re-reading live ID and cwd. Stop on shutdown. Exclude `ctx.agent.kind === "sub"`. |
| Timers | Use platform `setTimeout` and `clearTimeout`, unreference the handle, and handle errors from detached callbacks. | Use `ctx.setTimeout` / `ctx.clearTimer`. Managed timers clear on shutdown, not necessarily on live extension suspension. |
| Send | `ExtensionAPI.sendUserMessage` returns `void` and reports async errors in the host. Use `followUp` even after an idle check because the host may become busy. | `sendUserMessage` returns `Promise<void>`; explicit `followUp` goes through the queue even at idle. Omission can steer while busy. |
| Tool approval | No host approval layer for extension tools. | Register `do_later` with `{ tier: "write", policy: "allow" }` so host approval modes do not add a second prompt. Explicit user deny policies and restricted folders still apply. |
| Inactive sessions | `sendUserMessage` has no target argument. The command context can switch active sessions; that is not inactive delivery. | Bound to the live session, likewise no target argument. Public session creation or switching is not delivery to an existing inactive conversation. |

Recheck ownership and the recorded state after each dialog. Scheduling a new prompt does not pause already saved schedules. Awaiting a send or receipt does not keep the process alive. OMP checks `getCommands()` immediately before dispatch: the active `do-later` extension command must carry the factory's own description reference. An absent or shadowed registration fails closed; this uses the public dynamic command list, not private runner APIs. Already accepted follow-ups are owned by the host queue and cannot be retracted by extension disable.

## Validation evidence

| Area | Evidence |
| --- | --- |
| Core schedule, timezone, DST, command, storage, claim, rejection, and fake-timer behavior | `bun test`; 16 deterministic tests pass. |
| Pi and OMP lifecycle, UI, busy follow-up delivery, inactive-session safety, reload, restart, and catch-up | Bun PTY smoke tests pass against Pi `1.10.0` and OMP `19.8.6`; OMP runs with `tools.approvalMode: always-ask` to prove the tool does not add a host approval prompt. |
| Live OMP disable/re-enable | Installed-package probe passes; disabled extension does not claim or send due work. |
| Package build and archive contents | Both entries build with host packages externalized; `npm pack --dry-run` includes source, built entries, docs, manifest, README, changelog, and license. |
| Package installation | A packed tarball installed with npm in an isolated fixture loads in both hosts. |

The verified runtime matrix covers local filesystems on Pi `1.10.0` and OMP `19.8.6`. Inactive-session delivery is not supported.

## Public sources

- Pi: [extensions](https://docs.pi.dev/latest/extensions), [packages](https://docs.pi.dev/latest/packages), [1.10.0 extension types](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/core/extensions/types.ts).
- OMP: [19.8.6 extension types](https://github.com/can1357/oh-my-pi/blob/v19.8.6/packages/coding-agent/src/extensibility/extensions/types.ts), [extension guide](https://github.com/can1357/oh-my-pi/blob/v19.8.6/docs/extensions.md), [loader and package discovery](https://github.com/can1357/oh-my-pi/blob/v19.8.6/docs/extension-loading.md), [session send behavior](https://github.com/can1357/oh-my-pi/blob/v19.8.6/packages/coding-agent/src/session/agent-session.ts#L14006-L14066).
