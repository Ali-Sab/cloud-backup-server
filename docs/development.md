# Development

---

## Setup

```bash
make setup     # creates .env from .env.example, runs go mod tidy and npm install
```

Edit `.env`. Set the sign-in values (see the README, Configuration).

---

## Running the server

```bash
make up        # creates data/ (mode 700), builds the image and starts the server
make logs      # follow the server log
make down      # stop the server
```

Check the server with `curl http://127.0.0.1:8085/backup/healthz`.

### Running with a local account-manager

Use these values in `.env` for a local run:

| Variable | Value |
|----------|-------|
| `PUBLIC_ORIGIN` | `http://localhost:8085` |
| `COOKIE_SECURE` | `false` |
| `ACCOUNT_MANAGER_URL` | the account-manager address, for example `http://localhost:3001` |
| `JWT_ISSUER` | the issuer of that account-manager |

With `COOKIE_SECURE=false`, the web page is at `http://127.0.0.1:8085/backup/`.

The OAuth redirect URI that account-manager must allow is
`http://localhost:8085/backup/oauth/callback`.

account-manager needs:

- the `cloud-backup` client and the `cloud-backup-device` client, each with its secret,
- the `uid` claim in the access token.

A container needs an address that it can reach for `ACCOUNT_MANAGER_INTERNAL_URL`. Set it when
`localhost` in the container is not the account-manager.

---

## Running the backend without Docker

```bash
cd backend
go run ./cmd/server serve
```

Set the variables in the environment first. `DATA_DIR` defaults to `/data`. Set it to a local
directory, for example `DATA_DIR=$PWD/../data`.

---

## Tests

```bash
make test-backend      # go test -race ./... (needs Go on the host)
make test-backend-pi   # go test -p=1 in a golang container, 900 MB limit
make test-frontend     # Jest
make test              # both
```

The Go tests use temporary SQLite files and temporary data directories. They need no network
beyond loopback.

`make test-backend-pi` runs one package at a time (`-p=1`). Use it on a small machine.

### Phone import: dry run

`import --dry-run` reads a staging directory and reports what an import would do. It writes
nothing. Use a real folder ID from `GET /backup/api/folders`.

```bash
cd backend
DATA_DIR=/path/to/data go run ./cmd/server import --dry-run \
  --staging /path/to/staging --folder <id>
```

### Phone import: throughput and memory

`internal/importer/measure_test.go` is skipped unless `IMPORT_MEASURE_BYTES` is set. It writes
synthetic files into a temporary directory, then logs the file count, bytes, seconds, MiB/s and
peak memory. The seconds and MiB/s cover the importer only. The files are written before the timer starts, but in the same test process and cgroup. So `VmHWM` and `memory.peak` include the file generation too. It has no HTTP load.

Build the test binary, then run it in a container with a 96 MiB memory limit. Use a disk directory,
not `/tmp`, because `/tmp` may be a tmpfs:

```bash
cd backend
W=$(mktemp -d "$HOME/importer-measure.XXXXXX"); mkdir "$W/work"
CGO_ENABLED=0 go test -c -o "$W/importer.test" ./internal/importer
docker run --rm -m 96m --memory-swap 96m --oom-score-adj=1000 --user "$(id -u):$(id -g)" \
  -e GOMEMLIMIT=64MiB -e TMPDIR=/work -e IMPORT_MEASURE_BYTES=1073741824 \
  -v "$W:/m:ro" -v "$W/work:/work" golang:1.27.4-bookworm \
  /m/importer.test -test.run '^TestImportMeasure$' -test.v
rm -rf "$W"
```

`IMPORT_MEASURE_BYTES` sets the total size: one file is a quarter of it and the rest are 5 MiB
each. `VmHWM` is the peak resident memory of the test process, and it includes the synthetic file
generation. `memory.peak` is the cgroup peak, and it includes that generation and page cache. Run one heavy job at a time.

---

## CI

The workflows in `.github/workflows/ci.yml` and `.github/workflows/release.yml` run these steps:

| Job | Steps |
|-----|-------|
| `backend-unit` | `gofmt -l .` must print nothing; `go vet ./...`; `go test -race` with coverage |
| `frontend-unit` | `npm ci`; `npm test -- --ci`; `ELECTRON_SKIP_BINARY_DOWNLOAD=1` is set |
| Release | in `release.yml`, on a `v*` tag: `npm ci`; the tag must equal the package version; `dist:mac` and `dist:win` publish a draft release |

Run the same commands locally before you push.

---

## Frontend

```bash
cd frontend
npm ci
npm start      # starts the Electron app (electron .)
npm test -- --ci
```

In the app, enter the server address in Settings. A real sign-in needs the account-manager setup
above.

Sign-in opens the browser at the server's device sign-in page. You approve it there. The app
listens on `127.0.0.1` for the redirect and stops waiting after 5 minutes.

The app keeps its files in the user data folder of Electron:

- `config.json`: the server address and the folder links. A folder entry can hold a `skipped` list of
  relative paths,
- `token.bin`: the device token, encrypted with the OS key store. If no OS key store is available,
  the token is kept in memory only,
- `index/`: the local index.

Jest tests are in `frontend/__tests__/`. The Electron app is not started in the tests. The
`__mocks__/electron.js` file replaces Electron.

---

## Packaging and releases

The installer configuration is the `build` field of `frontend/package.json`. The app icon
and the tray icons in `frontend/assets/` are drawn from `frontend/scripts/dev/art/*.svg`; there is no
generator. The Windows installer includes `frontend/installer/installer.nsh`, which removes the
start-at-login entry at an uninstall.

`npm run dist:mac` needs macOS, and `npm run dist:win` needs Windows or Wine. Neither runs on the
Pi.

The installers are named `CloudBackup-<version>-mac.dmg` (and `.zip`) and
`CloudBackup-<version>-win-setup.exe`. The server builds these names from the version.

A release is a `vX.Y.Z` tag equal to the package version, pushed from `main`. The tag starts
`.github/workflows/release.yml`. It builds both installers and publishes a **draft** release. The
draft holds notes made from the commit subjects since the previous tag; edit them before you publish.
Publish the draft by hand on the Releases page. The feed files `latest.yml` (Windows) and
`latest-mac.yml` (macOS) must ship with the installers. Without them the app cannot find an update.
`latest-mac.yml` points at the ZIP, so the ZIP must ship with it, not only the DMG.

The builds are unsigned. On macOS the first open needs Control-click → Open. On Windows SmartScreen
may warn. The app takes updates from the signed-in server, which mirrors the published release, so
`latest.yml` and `latest-mac.yml` must still ship. An update on macOS opens the server's web page
(button **Open download page**) instead of installing itself, because the build is unsigned.

Release steps:

1. From `main`, tag the package version and push the tag, for example
   `git tag v0.1.0 && git push origin v0.1.0`.
2. Watch the workflow with `gh run watch`.
3. Check that the draft has the DMG, the ZIP, the Windows setup, `latest.yml` and `latest-mac.yml`.
4. Publish the draft (not as a pre-release).
5. Restart the server container, or wait up to 1 hour. The log says `release: mirrored <version>`.

The server mirrors releases only when `RELEASE_REPO` is set (`owner/name`). To withdraw the only
release, remove `data/releases` and restart. Unpublish it on GitHub too, or the server fetches it
again.

The data folder stays `cloud-backup-client`, so an update keeps the settings, the device token and
the local index.

---

## Project layout

```
backend/cmd/server/          entry point, configuration, housekeeping
backend/internal/api/        routes and handlers (one file per area)
backend/internal/auth/       sign-in, sessions and revocation
backend/internal/store/      SQLite metadata, versions, scans and the bin
backend/internal/blobstore/  blob files
backend/internal/importer/   phone camera-roll import
backend/internal/releases/   mirror of the newest published release
backend/internal/reponame/   repository name check
backend/internal/httpjson/   JSON responses
backend/internal/config/     environment reading and checks
backend/internal/fsutil/     file and directory sync
frontend/src/                desktop app (Electron main process and renderer)
frontend/__tests__/          Jest tests
docs/                        architecture, API and this guide
```

The API contract is in [api.md](api.md). The design is in [architecture.md](architecture.md).

---

## Code style

- **Go:** `gofmt` formatting. Comments say why, not what. Keep them short.
- **JavaScript:** no bundler. Plain ES2020.
- **Commits:** one clean commit per change, with a message that says what changed and why.
