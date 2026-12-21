# pi-do-later development and validation

Requires Bun `1.5.0` as pinned in `package.json`.

```sh
bun install --frozen-lockfile
bun run check
bun run lint
bun run format:check
bun test
bun run build
bun run test:hosts
npm pack --dry-run
```

The terminal integration test uses temporary profiles and a local deterministic model endpoint. To test the packed artifact independently of this checkout:

```sh
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
bun run build
tarball=$(npm pack --ignore-scripts --pack-destination "$out")
npm install --prefix "$out/consumer" --omit=dev --ignore-scripts "$out/$tarball"
DO_LATER_INSTALL=1 \
  DO_LATER_PACKAGE_DIR="$out/consumer/node_modules/@akbarsaputrait/pi-do-later" \
  bun run test:hosts
```

Tested runtime versions are Pi `1.10.0` and OMP `19.8.6`. See the [validation evidence](ARCHITECTURE.md#validation-evidence) for details.

## Local installation

After building, load the checkout directly in a host:

```sh
# Pi 1.10.0
pi install .

# oh-my-pi 19.8.6
omp plugin install .
```

Restart the host or reload extensions, then run `/do-later help`.
