# cloud-backup-server

Personal cloud backups: a Go server and an Electron desktop app. The frontend
experience is the product here — it is one of the few repos where it is. Judge
every change in the running app, not only in unit tests.

## Pipeline

- Test: `cd frontend && npx jest --silent`
- Backend test: `make test-backend` (Go), or `make test-backend-pi` on this
  Raspberry Pi, which runs the same tests in a memory-limited container.
- Typecheck/lint: none configured. Do not run or add one as part of a task.
- Smoke: `cd frontend && npm run smoke`, or `npm run smoke -- --flow <name>`
- Screenshots: cd frontend && node scripts/dev/steps/web-shots.js {out}
  (web page on the fake server: demo data, no sign-in, no credentials)
- Flows: `frontend/scripts/dev/smoke/flows/` — one file per flow, each a fresh
  Electron process against the in-memory fake server.
- Layout/geometry checks: `frontend/scripts/dev/steps/` (alignment, list,
  icon geometry). Use these for changes that only move things.

## Definition of done

- A new or changed user-visible action ships a new smoke flow or an extension
  of an existing one. "Jest covers it" is not done.
- A layout-only change runs the alignment/geometry steps instead of a new flow.
- `npm run smoke` is green before merge. No partial credit.

## Every flow must be able to fail

- Each flow records a negative check in `frontend/scripts/dev/README.md`:
  mutate the code the flow guards (or the fake server), run the flow, watch it
  fail, revert. Write down what was mutated and which assert fired.
- An unproven flow is not coverage. A flow that still passes after its mutation
  is a defect in the flow, not a pass.

## When a smoke flow is not required

- Pure refactor, copy/text change, dependency bump, or backend-only change
  with no frontend behaviour: run the Jest suite, the Go tests and the existing
  smoke suite instead of writing a flow. Say so in the PR; do not skip silently.

## Keeping the flows honest

- Never assert only on DOM text when the server or the disk can be read: also
  check the fake server over the real `docs/api.md` routes, and the local
  bytes and engine index on disk.
- No sleeps as synchronisation. Flows poll conditions (`wait`, `waitRowStatus`,
  `waitToast`); a `sleep` step is only for render settling in manual `steps/`
  files, never in a flow.
