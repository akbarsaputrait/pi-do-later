# pi-do-later specification

Status: implemented for Pi `1.10.0` and OMP `19.8.6`. See [README](../README.md) for installation and checks.

pi-do-later (`@akbarsaputrait/pi-do-later`) schedules a real user prompt in the Pi or oh-my-pi (OMP) session that created it. It is local and in-process. If the host closes or switches away, the prompt cannot run on time; it waits for that session to be reopened and eligible.

## MVP scope

- `/do-later`, a native terminal manager, and direct create/manage commands.
- One-time, fixed interval, daily, weekly, and weekday schedules. Bounded English command grammar, assistant fallback for unparsed direct time expressions, and IANA time zones.
- Durable schedules, one-session targeting, non-interrupting delivery, bounded execution history, and catch-up after resume.
- One create-only tool for explicit conversational scheduling. New schedules are confirmation-gated by default, with a profile setting to save without dialogs.
- Pi and OMP interactive terminal sessions only. Support is contingent on passing the host checks in [Architecture](ARCHITECTURE.md#validation-evidence).

## Commands

| Command after `/do-later` | Behavior |
| --- | --- |
| No arguments | Open the schedule manager. |
| `<when> "<prompt>"` | Parse the full time expression and preview before saving; when confirmation is disabled, save immediately. |
| `list` | Show schedules in this host profile, current session first. |
| `add` | Ask for time expression and prompt, then preview. |
| `edit <id>` | Edit the prompt, timing, or zone. Keep the ID and target. A timing edit starts a new cadence from the edited rule. |
| `pause <id>` / `resume <id>` | Stop or re-enable future automatic delivery. Neither retracts an accepted submission. |
| `run <id>` | Confirm one manual delivery in the original session. Available for paused schedules; does not unpause them. |
| `skip <id>` | Confirm and skip the next occurrence of a recurring schedule without changing its cadence. An overdue skip clears missed catch-up occurrences. |
| `delete <id>` | Confirm removal of the schedule and its history. Cannot retract a host-queued prompt. Block deletion during an active submission. |
| `settings` | Open Settings for the default time zone and creation confirmation preference. |
| `help` | Show accepted expressions, quoting, time-zone selection, and the in-process limit. |

Use the full stable ID or a unique displayed prefix. Reject ambiguous prefixes. Direct creation expects a double-quoted prompt; support `\"` and `\\` inside it. Don't execute or expand the prompt as a slash command. Empty prompts, invalid dates, unsupported forms, and trailing tokens do not create jobs. Cancel or Escape never saves. When confirmation is enabled, show the prompt, target, recurrence, resolved run time, UTC offset, and zone before confirmation; report the ID only after the save succeeds.

### Supported time phrases

| Type | Accepted form | Example |
| --- | --- | --- |
| One-time | `in <positive integer> <seconds/minutes/hours/days>`; `today at <time>`; `tomorrow at <time>`; `<YYYY-MM-DD> at <time>` | `/do-later in 30 minutes "Check whether the build succeeded"` |
| One-time | Named-zone local date/time, or an explicit ISO timestamp with offset | `/do-later tomorrow at 9am "Review my project"` |
| Interval | `every <positive integer> <minutes/hours/days>` | `/do-later every 30 minutes "Check build status"` |
| Daily | `every day at <time>` | `/do-later every day at 09:00 "Review status"` |
| Weekly | `every <weekday name> at <time>` | `/do-later every monday at 10am "Review pending tasks"` |
| Weekdays | `every weekday at <time>` (Monday to Friday) | `/do-later every weekday at 08:30 "Review recent commits"` |

Time phrases are case-insensitive, accept singular/plural units, and accept `HH:mm` or `h[:mm]am/pm`. Delays accept seconds; recurring intervals require at least one minute. A number without minutes or am/pm, e.g. `at 9`, needs clarification. Require an exact day/time for `next Friday`, `tomorrow morning`, numeric dates like `03/04`, and bare `every Monday`. Reject unsupported rules such as `every other Monday` rather than simplifying them. For a direct `/do-later <when> "<prompt>"` whose time expression cannot be resolved deterministically, send the time expression and prompt to the assistant fallback to interpret through `do_later`; validation and the configured confirmation behavior remain identical. `/do-later add` and `edit` keep the draft available in the add flow and explain the missing or unsupported part. Valid deterministic command phrases never invoke a model.

Use the host system's IANA zone on first use. The `/do-later settings` command and the manager's Settings action share a dialog that can set a default IANA zone for new schedules and toggle **Confirm before saving** (default On). When it is Off, new schedules from direct creation, the add flow, and the conversational tool/fallback save immediately without a confirmation dialog. Edit, delete, run now, and resuming after an unconfirmed delivery keep their own confirmations. Calendar/time phrases can override the default zone with `in <IANA zone>` at the end of the time expression; reject abbreviations such as `CST`. Defaults do not change saved schedules. An offset-bearing timestamp specifies its own instant and cannot also take a named-zone override. `UTC` is accepted. The calendar zone is fixed when saved. A day in an interval or relative delay is 24 elapsed hours. Intervals start after one full interval, anchored at creation or the last timing edit.

A one-time local time in a clock gap needs a different time; an overlap needs an offset to choose the instant. Recurring calendar rules skip nonexistent local times and choose the earlier instant in overlaps, once per local date. Show that policy with the recurrence, and show the actual next valid time. Reject past one-time dates rather than turning them into run-now requests.

## Manager

Use native `select`, `input`, `confirm`, and `notify`. No custom overlay, palette, shortcuts, or background widget. Use the host's selection highlight. Put the next time and status first in each compact list row; show the full target, recurrence, prompt, and last result on selection. List current-session schedules first, ordered by next run; other sessions are listed separately. Scope is the current host profile, not a merged Pi/OMP view.

- **Add** and **Settings** are available from the list, including when empty. The `settings` subcommand opens the same settings dialog directly. Settings controls the default time zone and the creation confirmation preference. Selecting a schedule opens **Edit**, **Run now**, **Pause/Resume**, **Skip next**, **Delete**, and **History**, where applicable. **Skip next** applies to recurring schedules and records a `Skipped` history entry; an overdue skip clears missed catch-up occurrences. Back returns to the previous list; Escape cancels the current dialog.
- History shows up to 20 recent attempts and skips per schedule with original due time (if scheduled), action time, outcome, and any actionable error. `Delivered` means the user prompt entered the conversation, not that the task succeeded.
- Show `Enabled`, `Paused`, or `Completed` separately from delivery state: `Pending` (with reason), `Queued` (host acceptance observed), `Delivered`, `Failed`, or `Delivery unconfirmed`. Show no next time for a completed schedule. Give storage errors and unavailable targets distinct messages. Use IDs, time and plain text labels, not color alone.
- Edit, pause/resume, and delete can manage other sessions' stored jobs in this profile. Run now requires the original session and the recorded working directory; when unavailable, show what to reopen. Refresh rows after each action. Don't mutate a stale draft after a session switch, concurrent edit, or submission.

## Delivery and catch-up

- Deliver only in the matching, supported foreground session and recorded working directory. Resuming the same session is supported; forks, new sessions, a different profile, or a different directory are not substitutes. When the target is absent, mark the job pending in the manager. Don't start or switch sessions, write prompts into inactive transcripts, or scan other profiles to deliver.
- Require a resumable session before creating a job. If the session is ephemeral or its transcript has not been written yet, explain how to return after a regular exchange in a persisted session. Don't force a turn or write a host transcript to make a session resumable.
- When the agent is busy, use the host's documented `followUp` mode. Never steer or interrupt tool calls. Keep no more than one scheduled submission outstanding per target session; other due jobs stay on disk. OMP can hold follow-ups after an interrupt; pi-do-later does not force them to drain. Do not submit inline in `session_start`.
- Reconcile on start, reload, and return to the original session, and when the timer wakes. An overdue one-time job gets at most one **automatic submission**. Recurring jobs coalesce elapsed occurrences into one attempt, then rejoin their original cadence at a slot strictly after that attempt settles. An intentionally paused recurring job skips time spent paused. A paused one-time job keeps its due instant and becomes eligible again on resume.
- Run now is a deliberate action. A pending one-time job consumes its sole due occurrence if run manually. A recurring manual run before its next due time leaves the cadence unchanged; if already due, it consumes the overdue group. Editing a completed or failed one-time job to a future time explicitly rearms it. A completed one-time job cannot run again without rearming.
- Once submission may have happened, never automatically retry the occurrence. A proven rejection is `Failed`; unresolved acceptance or an interrupted commit is `Delivery unconfirmed`. Unconfirmed attempts pause that job and show how to inspect the original session's transcript and queue. A late matching receipt can confirm delivery, but does not silently unpause. Run now after a failed/unconfirmed attempt requires explicit confirmation; for unconfirmed delivery, warn that a repeat may duplicate work and require the original queue to be clear. No retry loop.

## Conversational scheduling

Offer one create-only tool, conceptually `do_later`. The slash command remains the primary interaction and works without a model. The tool accepts the prompt and structured inputs: relative delay, local date plus time and zone (or offset-bearing instant), interval, or a calendar rule with exact time and, if weekly, a weekday. Date resolution and validation are shared with the command. Do not accept a guessed hour for “tomorrow morning”; ask the user for a time. Do not infer recurrence from casual conversation.

The tool description restricts use to explicit user requests to schedule or follow up. New schedules require confirmation by default. When **Confirm before saving** is On, runtime enforcement is a fresh native confirmation of the exact target, prompt, and time for every creation, after validation. This is the source of authority, not a claim from the model that the user asked; no interactive confirmation means no write. When the user turns the setting Off, validated creation through the tool, fallback, direct command, or add flow writes immediately without a dialog; the tool description still restricts the model to explicit requests, but there is no confirmation barrier. Edit, delete, run now, and resuming after unconfirmed delivery still confirm independently. Recheck session identity before writing. Cancel, validation errors, and save failures must not return a created ID. A scheduled prompt is not authorization to create another schedule.

On OMP, register the tool with write tier and an allow policy so the host's generic tool approval does not add a second prompt; explicit user deny policies and restricted folders can still block it. Pi has no equivalent host approval layer. The pi-do-later confirmation setting, not `tools.approval`, is the creation gate.

## Possible future improvements

Background/OS scheduling; inactive-session delivery if a safe public API becomes available; explicit retargeting; richer language/locale support; cron and monthly rules; remote UI support; optional keyboard shortcut; longer or exportable history. No cloud service, daemon, LaunchAgent, or systemd unit.
