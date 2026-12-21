# Changelog

## [0.2.0] - 2026-12-21

### Added

- Confirmed `/do-later skip <id>` and manager action to skip recurring occurrences without changing cadence. Skipped occurrences appear in history; overdue skips clear missed catch-up occurrences.

## [0.1.0] - 2026-12-21

### Added

- Pi and oh-my-pi extension entry points in one npm package.
- Session-bound one-time and recurring prompt scheduling.
- Native schedule manager, execution history, and create-only agent scheduling.
- Direct `/do-later` assistant fallback for unparsed time expressions, second-granularity delays, and argument completions.
- **Confirm before saving** setting in `/do-later settings` and `/do-later` → Settings; default On, Off saves new schedules without a dialog.
- `/do-later settings` subcommand and argument completion.

### Changed

- Renamed the create-only agent tool from `do_later_schedule` to `do_later` for a consistent CLI label.
- OMP `do_later` declares write tier with allow policy so host tool approval does not add an extra step.
- Persistent local storage, catch-up handling, and non-interrupting follow-up delivery.
