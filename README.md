<p align="center">
  <img src="banner.webp" alt="pi-do-later banner for scheduling prompts in Pi and oh-my-pi" width="836" height="471">
</p>

# pi-do-later

A TypeScript extension for [Pi](https://docs.pi.dev/latest/extensions) and [oh-my-pi](https://github.com/can1357/oh-my-pi) (OMP) that schedules prompts for the current session and delivers them later as real user messages.

## What it feels like

Inside a Pi or OMP session:

```text
/do-later tomorrow at 9am "Review my project"

Save scheduled prompt?
Review my project
One time
Next: 2026-12-22 09:00:00 +07:00 (Asia/Jakarta)
~/project · 3f9b462f-09ca-4d15-9056-909df6d8c62d

/do-later list
2026-12-22 09:00:00 +07:00 (Asia/Jakarta) · enabled · Review my project · One time · This session · No runs yet · 95dd4da7
```

## Why this instead of cron or a manual reminder

- **Tied to one session.** A schedule records the runtime, profile, session, and working directory. It delivers only when that original session is open in that directory; it never redirects to whichever session is active.
- **No second process.** It runs as a host extension with local JSON storage. There is no daemon, cron entry, cloud service, or copy of your conversation.
- **Waits for busy agents.** Prompts use the host's `followUp` queue instead of steering, so they do not interrupt active tool calls.
- **Bounded catch-up.** When the original session reopens, an overdue one-time prompt is tried at most once, and overdue recurring occurrences are coalesced into one attempt.

It is not for background delivery while Pi or OMP is closed, waking a closed host, remote sessions, headless runs, or other hosts. Use cron or your system scheduler for OS-level reminders.

## Install

Tested with Pi `1.10.0` and OMP `19.8.6`.

```sh
# Pi
pi install npm:@akbarsaputrait/pi-do-later

# oh-my-pi (OMP)
omp plugin install @akbarsaputrait/pi-do-later
```

Restart Pi or OMP, or reload extensions. Then run `/do-later help` in a session to verify that the command loaded.

For local checkout development and validation, see [Development](docs/DEVELOPMENT.md).

## Use

```text
/do-later in 30 minutes "Check deployment status"
/do-later tomorrow at 9am "Review my project"
/do-later every weekday at 08:30 in Asia/Jakarta "Review the queue"
```

Supported forms: `in 20 minutes`, `today at 09:00` / `tomorrow at 09:00` / `YYYY-MM-DD at 9am`, `every 30 minutes`, `every day at 09:00`, `every monday at 10am`, and `every weekday at 08:30`. Add `in <IANA zone>` after a calendar expression to override the default zone.

Prompts must be double-quoted. Times accept `HH:mm` or `h[:mm]am/pm`; durations are positive whole seconds, minutes, hours, or days, and recurring intervals need at least 1 minute. Ambiguous expressions such as `tomorrow morning` or `every Monday` are rejected or prompt for an exact time. A direct `/do-later <when> "<prompt>"` time expression that the built-in parser cannot resolve is handed to the assistant as a fallback to interpret through `do_later`; it still uses structured validation and your configured confirmation. Native `/do-later add` and `edit` stay deterministic.

Common commands:

- `/do-later` opens the terminal manager for add, edit, pause, resume, run, skip, delete, and history.
- `/do-later settings` opens Settings directly for the default time zone and creation confirmation.
- `/do-later list` lists schedules in the current profile, current session first.
- `/do-later skip <id>` skips the next occurrence of a recurring schedule, preserving its cadence.
- `/do-later help` shows usage and accepted expressions.

The manager uses native terminal dialogs and shows the target, resolved time, and UTC offset before saving by default. Full command and grammar reference: [Specification](docs/SPEC.md#commands).

### Confirmation setting

Open `/do-later settings` (also available as **Settings** in `/do-later`) to toggle **Confirm before saving** and change the default time zone.

- **On (default):** every new schedule shows a native confirmation with the prompt, target, and resolved time before it is saved.
- **Off:** new schedules from direct `/do-later`, the add flow, chat, and the parser fallback save immediately without a confirmation dialog. Edit, delete, run now, and resuming after an unconfirmed delivery still ask for confirmation.

OMP tool approval is not an extra step here: `do_later` declares write tier with an allow policy, so you don't need to configure `tools.approval` or `tools.approvalMode` for first-time use. Your pi-do-later confirmation setting is the creation gate. Explicit OMP deny policies and restricted folders can still block the call.

## Schedule from chat

The extension also registers one create-only tool, `do_later`. When you explicitly ask the assistant to schedule a prompt, it can call that tool with structured fields (delay, exact date/time, interval, or calendar rule); pi-do-later asks you to confirm the target, prompt, and resolved time before saving by default, or saves immediately if you turned confirmation off. Management stays in `/do-later`.

See [Specification](docs/SPEC.md#conversational-scheduling) for tool rules.

## Behavior and storage

Schedules run only while Pi or OMP is open. Closing the host stops timers; when the original session is reopened, pi-do-later reconciles overdue work as described above. Inactive sessions are not opened automatically.

If delivery may have happened but cannot be confirmed, pi-do-later marks **Delivery unconfirmed** and pauses that schedule instead of risking an automatic duplicate. Inspect the original session transcript and follow-up queue before manually retrying; a manual retry can repeat work.

Data lives in versioned JSON under the active host agent directory (`do-later/pi/` or `do-later/omp/`). Settings hold the default time zone and creation confirmation preference. Files are written atomically with a short per-file lock. Local filesystems only.

## Documentation

- [Specification](docs/SPEC.md) - command and schedule grammar, time zones, delivery, catch-up.
- [Architecture](docs/ARCHITECTURE.md) - storage layout, locking, and host integration.
- [Design decisions](docs/DECISIONS.md) - tradeoffs and scope.
- [Troubleshooting](docs/TROUBLESHOOTING.md) - common recovery steps.
- [Development](docs/DEVELOPMENT.md) - checks, host tests, and packed-artifact validation.
- [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE)
