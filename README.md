# Cloud Backup Server

Cloud Backup is one Go service. It stores file metadata in SQLite and file content in a folder of
files on disk. Users sign in through account-manager. Explicit deletes go to a 90-day recycle bin.

> **Status:** the desktop app can sign in, manage devices and change settings, back up folders and
> browse their files. The web page is included.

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
| `RELEASE_REPO` | *(empty)* | GitHub repository (`owner/name`) whose newest published release the server mirrors. Off when empty |
| `IMPORT_ENABLED` | `false` | Set to `true` to turn on the phone import. Other values fail to start |
| `IMPORT_STAGING_DIR` | *(required if import is on)* | Absolute path to the staging directory the import reads. The container needs a read-only mount of it |
| `IMPORT_FOLDER_ID` | *(required if import is on)* | ID of the live folder that receives the files |
| `LISTEN_ADDR` | `:8085` | Listen address inside the container |
| `DATA_DIR` | `/data` | Data directory. The image sets it |

The server does not start with a bad value. An error names the variable and never shows its value.

---

## Snapshots and recovery

The server writes one database snapshot each UTC day into `data/snapshots/`, and it keeps the
newest 7. Three commands help you recover: `verify` checks the stored files, `export` copies one
folder to a readable directory, and `after-restore` prepares a restored database. Run them with
`docker compose run --rm backend <command>`. See [Recovery](docs/architecture.md#recovery).

After a phone import, `prune --staging <dir> --folder <id>` reports which staging files the
server already holds, and `--apply` deletes them. The server container mounts the staging
directory read-only, so run prune in a container that mounts it read-write.

---

## Desktop app

The desktop app is in `frontend/`. Run it with `npm start`. See [docs/development.md](docs/development.md).
To look at the app without a Windows PC or a real account, run `npm run harness` in `frontend/`.
It starts the real app against a local fake server and can be driven and screenshotted; see
[frontend/scripts/dev/README.md](frontend/scripts/dev/README.md).
The folder views work: back up a folder, open it to browse its files and versions, and restore a
version. In the version list you can also compare a version with the current one.
The preview plays videos and the motion of a Live Photo; a HEIC still does not show, and some videos
do not play on some computers. For a file on this PC, **Open on this PC** opens it in another program.

- **Server:** enter the server address in Settings. Use `https://`. `http://` works only for
  `localhost` and `127.0.0.1`. The address has no path, query or fragment.
- **Sign in:** the app opens your browser. Approve the sign-in there. The app waits up to 5 minutes.
- **Devices:** the Account panel lists this account's devices. Revoke removes a device's access,
  and that computer must sign in again.
- **Change server:** the app asks you to confirm in a system dialog. The change signs you out and
  unlinks folders on this PC.
- **Folders:** after sign-out, an expired sign-in or an account change, a folder must be picked
  again before it can be linked.
- **Get files back:** open a folder and choose **Download N files**. N counts the files in the
  current view that are on the server and not on this PC, plus the newer server files that can
  replace the local copy safely. A folder card with newer server files also has a **Download newer
  files** button. It opens the folder and the file list together. A list of those files opens.
  Newer files have a `Newer on server` tag, and the summary says that they replace the local copy
  only if it did not change here. A newer file replaces the local copy only when the local content
  is in the server history and, when the app knows the last backup base, still equals it. Files
  that conflict with the server, and files that changed only on this PC, are not in the list. A file that changes on this
  PC during the download is not changed, and the failed-file list gives the reason. A replacement
  never uploads a file and never makes a new server version. Search the list, then choose
  **Download** or **Cancel**. Search changes only what you see; Download gets every file in the
  view. They go into the linked folder, with the same paths. A file that is already there is not
  changed, unless it is on the newer list. **Cancel** stops after the current file; download again
  to get the rest. The download continues when you close the window (unless closing quits), and
  stops when you quit the app, sign out, change the server or stop backing up the folder. To get one file or an earlier
  version, use the buttons on the file.
- **Phone photos:** the import folder's card has an **Import phone photos** button. It appears only
  when the server has phone import turned on. The import runs on the server, and the files are not
  copied to this PC.
- **Skip files:** right-click a file and choose `Skip this file in backups` to keep it out of folder
  backups. Choose `Include in backups` to add it again. A skipped file shows a `⊘` marker in the list.
- **Exclusions:** each folder has exclusion rules for files that must never be backed up or restored.
- **Settings:** the theme and auto-backup settings are saved on this PC. Auto-backup carries over
  from an earlier version; the other settings return to their defaults once.
- **Open Settings:** press Ctrl+, (Cmd+, on macOS), or use the app menu or the tray menu.
- **Close the window:** by default the app keeps running in the tray (on macOS, in the Dock and the
  menu bar), and the first time it says so. Settings → **When I close the window** can quit it
  instead. Where there is no tray, the choice is not shown. On Windows and Linux with no tray, closing
  the window quits the app and does not ask, also while a backup or download runs.
- **Quit warnings:** if a backup or a download runs, Quit (and a close that quits, and an update
  install) asks first. The app never holds an operating system shutdown.
- **Window:** the app keeps its size, position and maximized state. The smallest size is 320 × 400.
- **Uninstall:** the Windows uninstaller removes the start-at-login entry and keeps your settings.
  On macOS, turn off start at sign-in before you delete the app.
- **Log:** Settings → About → **Show log** opens the folder with the app's log file. The log holds
  event names, codes and counts. Read it before you share it.
- **Start with the computer:** on Windows and macOS, Settings has the switch
  `Start Cloud Backup when I sign in to this computer`. It is off by default. The app then starts
  with no window, and the tray or menu-bar icon opens it. If you move the repository folder, turn
  the switch on again. On macOS the switch writes
  `~/Library/LaunchAgents/com.cloud-backup.desktop.plist`; delete that file to remove the entry by
  hand. macOS can tell you that a background item was added.
- **Install:** get the installer from the web page (header link **Get the app**), or from the Releases
  page. On macOS, open the DMG and drag the app to Applications. On Windows, run the NSIS setup. Later updates install without the setup window. The
  macOS build is unsigned, so the first open needs Control-click → Open. If macOS says the app is
  damaged, run `xattr -cr "/Applications/Cloud Backup.app"`.
- **Updates:** the app gets updates from your server. While you are signed in, it checks at start and
  then each hour, and asks when there is a new version. **Update** installs it, **Remind me later**
  asks again after a day, and **Don't ask again** skips that version. On Windows, the app downloads
  the update, then restarts to install it. The restart stops a running backup or download. On macOS it opens the web page, where you can download the
  new DMG, because the build is unsigned. Settings → About also checks by hand.
- To run a program or script, use the file manager.

---

## Web page

The same service serves the web page at `/backup/`. No extra deploy is needed. Sign in through
account-manager. The page can browse folders and versions, search, view history and manage devices.
Folder lists sort newest first by default. The sort choice (oldest first, or name) is remembered in
that browser. The top of a backup folder has a **By day** tab and **Photos**, **Live Photos** and
**Videos** lists. Search matches part of the file path, not only the file name.
JPG and PNG photos show on the file page. HEIC photos show in Safari (version 17 or later, and any
browser on iOS 17 or later); other browsers say to download them. Videos (MOV, MP4) play on the file
page. A Live Photo with its motion backed up has a **Play motion** button above the photo. Tap the photo or the button
to play the motion, with no sound. When a browser cannot show a HEIC Live Photo but can play its
motion, the page shows the clip with **Play motion**. Some computer browsers cannot play iPhone video, so use Download
for those files. Other files download as attachments only. Every server delete goes to the bin first. Delete forever and empty
bin free space. On a file page, tick old versions (or **Select all except current**) and choose
**Move selected to bin…** to clear several at once. The **Bin** tab lists what is in the bin, with
**Restore**, **Delete forever…** and **Empty bin…**. Destructive actions ask for a typed confirmation.
When the server mirrors a release, the Folders page has buttons to download the desktop app for
Windows and Mac.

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

[GNU Affero General Public License v3.0](LICENSE)
