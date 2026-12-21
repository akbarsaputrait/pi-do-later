# pi-do-later design decisions

Status: implemented for Pi `1.10.0` and OMP `19.8.6`. See [validation evidence](ARCHITECTURE.md#validation-evidence).

| Decision | Why this choice | Tradeoff or rejected alternative |
| --- | --- | --- |
| Target the original session only | Prompts often depend on its context and tools. A matching repository or session name is not enough. | No automatic retarget, active-session fallback, transcript injection, or launch of a new agent process. Public send methods on both hosts bind to the live session. |
| One package, two typed entry files | Pi and OMP have different lifecycle boundaries, timer ownership, and send acknowledgment. | Do not create two implementations or use runtime-name guesses to select a hidden compatibility branch. |
| Native manager plus bounded English grammar | Common requests work fast without a model, and a preview exposes exact time and target. Direct time expressions the grammar cannot parse fall back to the model tool. | No open-ended language inference in the grammar, cron, custom terminal components, or default shortcut. Fallback applies only to direct creation, not native add/edit or management. |
| One create-only model tool with configurable confirmation | Users can ask in conversation or as direct-command fallback without learning command syntax. Confirmation stays on by default for safety; users can opt into zero-dialog creation in profile settings. OMP host tool approval is declared `write` + `allow` so it does not add a second approval layer. | No hidden model-facing management tools. When confirmation is Off, a model-requested creation can save without a human prompt, so only the tool description's explicit-request restriction remains. Edit/delete/run keep their confirmations. Do not add a free-form date parser in code; the model fallback still resolves through the same structured schema. |
| Fixed-zone calendar rules and elapsed intervals | Weekday appointments keep wall time; “every 30 minutes” measures elapsed time. | No zone abbreviations or assumed times. Gaps skip an occurrence, overlaps use the first slot; ambiguous one-time inputs require clarification. Prefer a tested portable date primitive; one focused dependency is acceptable if the supported runtimes lack it. |
| Per-session JSON, short lock, durable claim | Small local files are inspectable and isolate unrelated sessions. A claim guards against repeat sends across sessions and processes. | Atomic rename alone is not concurrency control. No database or lease auto-stealing. A hard crash while holding a lock may require explicit offline recovery. |
| Explicit follow-up, not steer | Both hosts expose `followUp`, but OMP can steer by default if the host becomes busy. | A busy prompt can wait in the host queue. Keep the extension's own outstanding delivery count bounded and never force a deliberate interrupt to resume. |
| Do not replay a possibly submitted occurrence | Pi's `void` and OMP's queue promise cannot confirm transcript delivery. A duplicate user prompt might repeat real work. | A crash may cost an occurrence. Show an unconfirmed state and require an explicit decision before a manual repeat. Do not claim exactly-once. |
| One catch-up per enabled schedule | Users get a missed instruction when its session is available without a replay storm after downtime. | Recurring jobs coalesce and stay on cadence; deliberately paused recurring jobs skip the pause window. No execution while the host is closed. |

## Distribution decisions

- Package version is `0.1.0`; license is MIT. The author is the public GitHub account holder `Akbar Anung Yudha Saputra`.
- `pi.extensions` and `omp.extensions` point to `dist/do-later-pi.js` and `dist/do-later-omp.js`. `src/` is also included for transparency; tests, lockfiles, configs, and development tools are excluded from the npm archive.
- Runtime host packages and TypeBox are optional peer dependencies; Temporal and Zod are the only runtime dependencies.
- The repository is [akbarsaputrait/pi-do-later](https://github.com/akbarsaputrait/pi-do-later), and `package.json` declares the matching repository, homepage, and issue tracker URLs.
- Pi installation uses `pi install npm:@akbarsaputrait/pi-do-later`; OMP uses `omp plugin install @akbarsaputrait/pi-do-later`.

Use `@js-temporal/polyfill` for portable time-zone resolution and Zod Mini for untrusted JSON and tool input validation. OMP suspension ownership and transcript correlation passed on OMP `19.8.6`. See [validation evidence](ARCHITECTURE.md#validation-evidence).
