# Goals

A quiet, local-first habit tracker PWA that works offline and keeps data on the device, with a weekly reflection with Claude and a to-do list shared with the drift desktop app.

## Success looks like

- Habits work fully offline, and the app installs to the home screen on Android, iOS and desktop. [from repo]
- Data stays in IndexedDB on the device, and a JSON backup can be exported from Settings. [from repo]
- The weekly reflection needs no API key and no charges (it uses a free claude.ai account). [from repo]
- The To-do tab and drift show the same list, syncing through `/api/tasks` and still working without a key. [from repo]
- Claude on claude.ai can add and complete to-dos through the OAuth-protected MCP connector. [from repo]
- `npm test`, `npm run lint` and `npm run build` pass. [inferred]

## Subsystems

- Habit tracker and Weekly page (`src`): vitest unit tests, `npm test`.
- Sync API (`api/tasks.ts`, `api/weekly.ts`, `docs/sync-api.md`): api tests under `npm test`.
- MCP connector and OAuth (`api/mcp.ts`, `api/oauth.ts`, `docs/mcp-connector.md`): api tests under `npm test`.
- Push reminders (`api/push*.ts`, `.github/workflows/remind.yml`, `docs/push-reminders.md`): the reminder response codes in the docs, tested under `npm test`.
- Weekly recap pull (`scripts/fetch-weekly.mjs`): the spawn test added in the latest commit.
- Build and lint: `npm run build` (`tsc -b` then `vite build`), `npm run lint`.

## Not goals

None stated in the docs.

## Decisions (Issac, 2026-12-31)

- Left to me ("whatever is best"). Defaults chosen: add a CI workflow that runs lint, test and build; success is daily use; agents run `npm run check` (lint, test, build) before a PR, and that script needs adding.
