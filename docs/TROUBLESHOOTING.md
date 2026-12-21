# pi-do-later troubleshooting

- **Command or tool missing:** restart the host or reload extensions. Confirm the package is installed in the profile you are using.
- **Schedule is pending:** open the original session with the same working directory. pi-do-later does not redirect prompts to another session.
- **Time is unexpected:** check the time zone and displayed UTC offset in the confirmation. With confirmation off, inspect the schedule with `/do-later list`. Calendar schedules retain their saved zone.
- **Approval prompts:** pi-do-later's creation confirmation is controlled by `/do-later settings` (or `/do-later` → Settings). OMP's tool-approval mode does not add a second prompt because `do_later` declares write tier with allow; explicit deny policies or restricted folders can still block it.
- **Delivery unconfirmed:** inspect the original session's transcript and queued follow-ups. Resolve the uncertainty before using **Run now**.
- **Store is locked:** close all sessions for the profile. Remove only the orphaned lock path printed in the error.
- **Store data is invalid or unreadable:** preserve the file and error details. pi-do-later fails closed rather than silently resetting schedules.

If the host reports an orphaned lock after a crash, first close all pi-do-later sessions using that profile. Then remove only the exact `.lock` file named in the error. Never remove it while a writer is active, and do not replace an unreadable JSON file with an empty one.

Storage paths:

- Pi: `~/.pi/agent/do-later/pi/`
- OMP: `~/.omp/agent/do-later/omp/`

Named profiles and host directory overrides use their active agent directory instead. Session files hold scheduled prompts and recent execution records. Settings hold the default time zone and whether new schedules require confirmation. Files are written atomically and use a short per-file lock. The store is outside the project working directory. Only local filesystems are supported; network-filesystem lock and rename semantics are unsupported. pi-do-later does not store credentials or copy conversation transcripts.
