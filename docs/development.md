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

---

## CI

The workflow in `.github/workflows/ci.yml` runs these steps:

| Job | Steps |
|-----|-------|
| `backend-unit` | `gofmt -l .` must print nothing; `go vet ./...`; `go test -race` with coverage |
| `frontend-unit` | `npm ci`; `npm test -- --ci`; `ELECTRON_SKIP_BINARY_DOWNLOAD=1` is set |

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

## Project layout

```
backend/cmd/server/          entry point, configuration, housekeeping
backend/internal/api/        routes and handlers (one file per area)
backend/internal/auth/       sign-in, sessions and revocation
backend/internal/store/      SQLite metadata, versions, scans and the bin
backend/internal/blobstore/  blob files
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
