# Cloud Backup Server

Cloud Backup is one Go service. It stores file metadata in SQLite and file content in a folder of
files on disk. Users sign in through account-manager. Explicit deletes go to a 90-day recycle bin.

> **Warning:** no client works with this server yet. The desktop app and the web page come in
> later updates.

---

## Requirements

| Tool | Notes |
|------|-------|
| Docker with Compose v2 | Runs the server container |
| account-manager | Issues the sign-in tokens. It must have both OAuth clients (see below) |
| Go 1.27 | Only for development and tests |

---

## Quick start

```bash
# 1. Create .env from the example, then set the sign-in values.
cp .env.example .env
$EDITOR .env

# 2. Create data/ and start the server.
make up

# 3. Check that the server answers.
curl http://127.0.0.1:8085/backup/healthz
# → ok
```

`make up` creates `data/` with mode 700, owned by the user who runs it. The container runs as uid
1000, so `data/` must be owned by uid 1000.

account-manager must issue the `uid` claim and must have both OAuth clients: `cloud-backup` for
web sessions and `cloud-backup-device` for desktop devices. Without them, sign-in fails. If
account-manager is down when the server starts, the server exits after a few retries.

---

## Configuration

The server reads these variables from the environment. Required variables have no default.

| Variable | Default | Description |
|----------|---------|-------------|
| `PUBLIC_ORIGIN` | *(required)* | Public origin of the server, such as `https://backup.example`. No path and no trailing slash |
| `ACCOUNT_MANAGER_URL` | *(required)* | account-manager base URL, as the browser sees it |
| `ACCOUNT_MANAGER_INTERNAL_URL` | `ACCOUNT_MANAGER_URL` | account-manager base URL, as the server sees it |
| `JWT_ISSUER` | *(required)* | Must equal the issuer of account-manager |
| `OAUTH_CLIENT_ID` | `cloud-backup` | Web client ID |
| `OAUTH_CLIENT_SECRET` | *(required)* | Web client secret |
| `OAUTH_DEVICE_CLIENT_ID` | `cloud-backup-device` | Desktop client ID. Must differ from `OAUTH_CLIENT_ID` |
| `OAUTH_DEVICE_CLIENT_SECRET` | *(required)* | Desktop client secret |
| `ALLOWED_USERS` | *(empty)* | Comma-separated subjects that may sign in. Admins always may |
| `COOKIE_SECURE` | `true` | Only the value `false` turns it off. Use `false` for plain http on localhost |
| `MIN_FREE_BYTES` | `1073741824` | Bytes that must stay free after an upload |
| `MAX_UPLOAD_BYTES` | `10737418240` | Largest accepted file |
| `LISTEN_ADDR` | `:8085` | Listen address inside the container |
| `DATA_DIR` | `/data` | Data directory. The image sets it |

The server does not start with a bad value. An error names the variable and never shows its value.

---

## Snapshots and recovery

The server writes one database snapshot each UTC day into `data/snapshots/`, and it keeps the
newest 7. Three commands help you recover: `verify` checks the stored files, `export` copies one
folder to a readable directory, and `after-restore` prepares a restored database. Run them with
`docker compose run --rm backend <command>`. See [Recovery](docs/architecture.md#recovery).

---

## Tests

```bash
make test-backend      # Go unit and end-to-end tests (temporary SQLite files)
make test-backend-pi   # same, in a container with a 900 MB memory limit
make test-frontend     # Jest tests for the desktop app
make test              # backend and frontend
```

---

## Make targets

```
make setup             Create .env, run go mod tidy, install npm packages
make up                Create data/, build the image and start the server
make down              Stop the server
make ps                Show service status
make logs              Follow the server log
make build             Rebuild the image
make test              Run all tests
make test-backend      Go tests
make test-backend-pi   Go tests in a memory-limited container
make test-frontend     Jest tests
make clean             Remove build artefacts
```

---

## Documentation

| Doc | Description |
|-----|-------------|
| [docs/architecture.md](docs/architecture.md) | Storage, bin, sign-in and revocation design |
| [docs/api.md](docs/api.md) | Routes, authentication, upload headers and errors |
| [docs/development.md](docs/development.md) | Local development with a local account-manager |

---

## License

[GNU General Public License v3.0](LICENSE)
