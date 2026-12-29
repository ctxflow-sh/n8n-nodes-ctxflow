# Tests

End to end tests of the node: a real n8n, a real ctxflow and a stub model. Node 24, no dependencies.

## Run it with the script

Linux, Node 24, PostgreSQL 17 server binaries, `npm`, `bash` and `tar`. No Docker.

```sh
npm ci && npm run build
node scripts/e2e.mts ~/.cache/ctxflow-e2e
```

The script starts its own PostgreSQL and ctxflow (the binary of the public image
`ghcr.io/ctxflow-sh/ctxflow-core`), sets ctxflow up, installs n8n, runs the suite and stops
everything. CI runs the same script.

- Everything is in the folder that you give. `n8n/` is a cache that stays (2.5 GB); `run-*` is
  removed at the end. Use a folder on disk, not in memory. As root, the folder must also be
  reachable by the `postgres` account.
- `E2E_PG_BIN`: folder of the PostgreSQL binaries, if they are not in `/usr/lib/postgresql/17/bin`
  or in `PATH`.
- `CTXFLOW_IMAGE_TAG`: tag of the ctxflow image (default `staging`).
- `node scripts/e2e.mts --clean <folder>` stops and removes what a killed run left behind.
- The n8n version is in `scripts/n8n/package.json`, with its lockfile.

## Run it against servers that you started

Build the package, set these variables and run from the repository root:

| Variable | Value |
|---|---|
| `CTXFLOW_TEST_N8N_BIN` | Path of the `n8n` executable |
| `CTXFLOW_TEST_PACKAGE_DIR` | Folder of the built package (`package.json` and `dist/`) |
| `CTXFLOW_TEST_URL` | Base URL of ctxflow |
| `CTXFLOW_TEST_INGEST_KEY` | Ingest key of the environment |
| `CTXFLOW_TEST_READ_KEY` | Key that reads the API of ctxflow |
| `CTXFLOW_TEST_ENVIRONMENT_ID` | Id of the environment |
| `CTXFLOW_TEST_ADMIN_EMAIL` | Email of an admin of ctxflow, to create score fields and prompts |
| `CTXFLOW_TEST_ADMIN_PASSWORD` | Password of that admin |

```sh
node --test --test-reporter=spec tests/e2e/*.test.mts
```

- The project of the environment must have "Store text" on.
- The test files run at the same time and share the ports through a socket lock of Linux.
- The suite uses the ports 5720-5739, and n8n user folders under `TMPDIR` that it removes at the end. Set `TMPDIR` to a folder on disk.
