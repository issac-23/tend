# Sync API

A small private API that lets drift (desktop) and the To-do tab in tend (phone) share one task list. It runs as a Vercel Node function in this project (`api/tasks.ts`) and stores tasks in Upstash Redis.

## Endpoints

All requests need `Authorization: Bearer <key>`. Only `GET`, `POST` and `OPTIONS` exist. There are no CORS headers, so only same-origin browser calls work; drift calls from Node and does not need them.

`GET /api/tasks` returns every task, soft-deleted ones included, so devices learn about deletes:

```json
{ "tasks": [ ... ], "serverTime": "2026-06-01T12:00:00.000Z" }
```

`POST /api/tasks` takes the tasks one device changed and returns the full merged list in the same shape:

```json
{ "tasks": [ ... ] }
```

`POST /api/tasks?since=<rev>` returns only what changed after revision `rev` (use 0 the first time), at most 1000 changed tasks at a time, plus the stored copy of every task you sent or had rejected:

```json
{ "tasks": [ ... ], "rejected": [], "rev": 1780315200042, "more": false, "serverTime": "..." }
```

Send `rev` back as the next `since`, but only after saving the tasks. When `more` is true, ask again straight away. Without `since` (or from a server that has no revisions, which leaves out `rev`) the reply is the full list. A client must treat this reply as changes to fold in, not as the whole list.

A task is `{ id (uuid), title (1 to 500 chars), category (school|emails|work|life), status (todo|pending|completed|cancelled), createdAt, updatedAt, deletedAt (ISO or null) }`. Unknown keys are rejected. A batch holds at most 1000 tasks and the body at most 1 MB. A task whose `updatedAt` is more than 5 minutes ahead of the server clock is skipped; its id comes back in `rejected` and the rest of the batch is merged. All the limits are in `api/_lib/config.ts`.

Merge rule, per id: the incoming copy wins only if its `updatedAt` is strictly newer; on a tie the stored copy stays. Nothing is hard-deleted: `deletedAt` stays set until a strictly newer update sends `deletedAt: null`.

Status codes: 200 ok, 204 OPTIONS, 400 invalid body, 401 bad or missing key, 405 other methods, 413 body too large, 503 sync not configured, 500 storage error.

## Set up

1. In the Vercel dashboard open the tend project, go to the Storage tab and add Upstash Redis. The integration injects `KV_REST_API_URL` and `KV_REST_API_TOKEN` (the `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` names also work).
2. Generate one key per device:

   ```
   node -e "console.log(crypto.randomBytes(32).toString('hex'))"
   ```

3. In Project Settings, Environment Variables, set `DRIFT_SYNC_KEYS` to the keys separated by commas, for example `key-for-laptop,key-for-phone`. Redeploy so the function sees it.
4. Put each device's key in that device's own config, never in the repo.

If `DRIFT_SYNC_KEYS` is missing or empty, every request returns 503. The API is never open by default. To revoke a device, remove its key from the list and redeploy.

Keys must never be committed. This repository is public: no keys, tokens or deployment URLs in code, docs, tests or commit messages.

## Concurrency

The merge runs as one Lua script inside Redis, so two simultaneous POSTs cannot lose each other's updates. Tasks live in one hash, `drift:tasks`, keyed by id. `drift:tasks:index` (a sorted set, task id scored by revision) and `drift:tasks:rev` (a counter) say what changed since a revision; both are rebuilt from the hash when missing.

## Weekly summary (`/api/weekly`)

tend uploads each week's habit summary (habit names, days met, totals and notes) here whenever a key is saved, whether or not habits are shared, so the laptop can write a Monday reflection note without the phone being on. It is a second Vercel function (`api/weekly.ts`) on the same Redis, with the same keys, bearer auth, 503 rules and no CORS. Only `GET`, `PUT` and `OPTIONS` exist.

`PUT /api/weekly` takes one week:

```json
{ "weekStart": "2026-06-01", "summary": "Week: 6/1/2026 - 6/7/2026 ...", "updatedAt": "2026-06-03T09:30:00.000Z" }
```

`weekStart` must be a real date that is a Monday (weeks run Monday to Sunday in the phone's local time), at most 14 days after the server's date. `summary` is 1 to 20480 bytes of text. `updatedAt` is ISO and must not be more than 5 minutes ahead of the server clock. Unknown keys are rejected and the body is at most 64 KB. The reply is `{ "weekStart", "updatedAt", "applied" }`: `updatedAt` is the one now stored for that week (null if the week was too old to keep) and `applied` says whether this copy won.

Rule per week: last writer wins on `updatedAt`, strictly newer replaces, a tie keeps the stored copy. Only the newest 12 weeks are kept; older ones are removed in the same Redis call as the write.

`GET /api/weekly?week=YYYY-MM-DD` returns that week's record `{ weekStart, summary, updatedAt }`. `GET /api/weekly` returns the record with the latest `weekStart`. Both return 404 when there is none; a `week` that is not a Monday date returns 400.

Status codes: 200 ok, 204 OPTIONS, 400 invalid body or week, 401 bad or missing key, 404 no record, 405 other methods, 413 body too large, 503 sync not configured, 500 storage error.

Storage: one hash, `drift:weekly`, keyed by `weekStart`. The write and the trim run as one Lua script, like the task merge.

## Habits (`/api/habits`)

Lets the phone and a laptop dashboard tick the same habits. It is another Vercel function (`api/habits.ts`) on the same Redis, with the same keys, bearer auth, 503 rules and no CORS. Only `GET`, `POST` and `OPTIONS` exist.

`GET /api/habits` returns everything kept. `habits` is `null` until a list has been posted:

```json
{
  "habits": {
    "at": "2026-06-01T08:00:00.000Z",
    "list": [{ "key": "3f0c...", "name": "water", "emoji": "💧", "target": 8, "unit": "glasses", "order": 0 }]
  },
  "days": [{ "key": "3f0c...", "date": "2026-06-01", "value": 3, "updatedAt": "2026-06-01T11:30:00.000Z" }],
  "serverTime": "2026-06-01T12:00:00.000Z"
}
```

`POST /api/habits` takes `{ "habits": { "at", "list" }, "days": [ ... ] }`, both optional, and returns the same full shape after the merge.

- A list item is `{ key, name (up to 200 chars), emoji (up to 40), target (0 to 1000000), unit (up to 50), order (0 to 100) }`, at most 100 of them. A key is 1 to 64 letters, digits, `-` or `_`.
- A day is `{ key, date (a real YYYY-MM-DD in the device's local time), value (0 to 1000000), updatedAt }`, at most 1000 in one POST. A `value` of 0 means unticked and is stored like any other value.
- Unknown keys are rejected and the body is at most 1 MB.

Merge rule: the list is replaced as a whole, only by one with a strictly newer `at`. Days merge per key and date: the incoming one wins only if its `updatedAt` is strictly newer. An `at` or `updatedAt` more than 5 minutes ahead of the server clock, or a `date` more than one day ahead of the server's UTC date, is skipped and the rest is merged; compare the reply with what you sent to notice. A device with a slow clock should stamp a change to a day at least 1 ms after the `updatedAt` it last saw for that day.

Days more than 62 days old are removed on every request. Status codes are the same as for tasks. Storage: `drift:habits` (a hash with `at` and `list`) and `drift:habits:days` (a hash keyed by `date|key`). Merge, trim and read run as one Lua script.

The list has one owner, the phone; the laptop should only post `days`. In tend the switch **Settings, Share habits with my laptop** is off by default, and nothing goes to this endpoint until it is on (the weekly summary above does not depend on it). Removing the key turns it off. It shares the active habits and the last 31 days. If the server already has a list and no habit on the phone was ever shared, as after a reinstall, tend neither sends nor applies anything until **Use this phone's habits instead** is chosen. A habit's key is a random UUID saved with the habit on its first sync, so it survives renames and is part of the JSON backup. The phone remembers, per habit and day, what it last agreed with the server (`habitDays` in IndexedDB) and works out from that what changed on which side. The time of a cleared or undone day is kept there too.

Restoring a backup on the phone that shared the habits counts as changing the restored days of the last 31 at that moment, so they beat what the server has. Anywhere else, as after a reinstall, the restored days keep the time they were last changed, so newer values on the server win. Either way, days from the last 31 that the backup lacks come back from the server. Habits in a backup from before keys existed take over the key of the habit on the phone with the same name and creation time; one that was renamed since gets a new key.

## Fetching last week on the laptop

`scripts/fetch-weekly.mjs` needs only `node`. It reads `url` and `key` from `~/.drift/sync.json` (the same file drift uses; `DRIFT_SYNC_FILE` or `--key-file` points elsewhere, `--url` or `DRIFT_SYNC_URL` overrides the address), fetches last week's summary (or `--week YYYY-MM-DD`) and prints it as Markdown. It never prints the key. Exit codes: 0 ok, 1 usage or setup problem, 2 key rejected (401), 3 no summary for that week (404), 4 offline or server error.

```
node scripts/fetch-weekly.mjs > "weekly-input.md"
```
