# pi-do-later development rules

- Product: `@akbarsaputrait/pi-do-later`, TypeScript, one npm package for Pi and oh-my-pi (OMP).
- Use Bun `1.5.0`, `bun.lock`, and strict TypeScript `7.1.2` as pinned in `package.json`. Use `bun install --frozen-lockfile`; do not add another package manager lockfile.
- Keep one statement per line. Leave a blank line between distinct steps in a function, particularly validation, writes, and user feedback. Wrap long conditions and avoid inline `try`/`catch` blocks.

## Start here

| Need | Reference |
| --- | --- |
| UX, schedule grammar, recurrence and scope | [docs/SPEC.md](docs/SPEC.md) |
| Data contracts, persistence and runtime checks | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| Tradeoffs and build order | [docs/DECISIONS.md](docs/DECISIONS.md) |

## Checks

| Check | Command |
| --- | --- |
| Strict typecheck | `bun run check` |
| Build both runtime entry points | `bun run build` |
| Lint source and tests | `bun run lint` |
| Format and verify TypeScript and public Markdown | `bun run format` / `bun run format:check` |
| Focused tests | `bun test test/schedule.test.ts test/store.test.ts test/scheduler.test.ts test/commands.test.ts` |
| Local Pi and OMP terminal probes | `bun run test:hosts` |
| Installed-package host probe | Pack and install fixture; set `DO_LATER_INSTALL=1` and `DO_LATER_PACKAGE_DIR` as in `docs/DEVELOPMENT.md`. |
| Inspect npm package contents | `npm pack --dry-run` |

## Runtime compatibility

- Verified runtime targets: Pi `1.10.0` (Node CLI) and OMP `19.8.6` (arm64 CLI), tested from unpacked npm tarballs with production dependencies. Broader runtime compatibility is not claimed.
- Before using a host API, read its official guide and check the target release's actual types. Use public package roots only: `@earendil-works/pi-coding-agent` and `@oh-my-pi/pi-coding-agent`. Do not import host internals or rely on OMP's Pi import rewriting for correctness.
- Pi: [extension guide](https://docs.pi.dev/latest/extensions), [packaging](https://docs.pi.dev/latest/packages), [official examples](https://github.com/earendil-works/pi/tree/main/packages/coding-agent/examples/extensions).
- OMP: [extensions](https://github.com/can1357/oh-my-pi/blob/main/docs/extensions.md), [loading](https://github.com/can1357/oh-my-pi/blob/main/docs/extension-loading.md), [plugin package commands](https://github.com/can1357/oh-my-pi/blob/main/docs/marketplace.md#cli-equivalents).
- Keep one typed entry per host and one shared scheduler. Use `pi.extensions` and `omp.extensions`; do not bundle either host. Follow Pi's peer rules if a host runtime value is imported.
- Register in the factory; start timers only in a live session. Pi owns cleanup via `session_shutdown`; OMP uses managed timers but must also handle `session_switch`, subagent exclusion, and live source suspension.
- Deliver actual user messages using explicit `followUp`, never steer. Pi's factory API returns `void`; OMP's promise is not proof of delivery. Keep claims durable, verify the live target before sending, and never automatically repeat uncertain submissions.
- Keep prompts and scheduling state private and outside project-controlled files. Treat corrupt state and ambiguous session ownership as blocking errors, not empty stores or delivery fallbacks.
- Keep `dist/` generated and ignored. `npm pack --dry-run` must include `dist/`, `src/`, docs, `README.md`, `CHANGELOG.md`, `LICENSE`, and `package.json`; never include `test/`, `node_modules/`, local profiles, or tokens.
- Pi npm installation uses `pi install npm:<package>`. OMP npm installation uses `omp plugin install <package>`; its local development equivalent is `omp plugin install <path>`. Verify both against the live CLI before documenting.
- The GitHub repository is `https://github.com/akbarsaputrait/pi-do-later` (remote `origin`). Package metadata points there; keep it consistent. The author name matches the `akbarsaputrait` GitHub profile.
- Use isolated profiles and deterministic fixtures for host tests. Verify packed-artifact installation and host loading before claiming runtime support. See the [validation evidence](docs/ARCHITECTURE.md#validation-evidence).
