# Push reminders

The To-do tab can send real Web Push notifications, so a reminder reaches your phone while tend is closed. A scheduled GitHub Actions job calls `POST /api/push-send` every 15 minutes. The endpoint only sends in a reminder hour, only once per hour, and only when there are open to-dos (status `todo` or `pending`, not deleted). The notification lists the count and up to three titles; tapping it opens `/todo`.

## Endpoints

- `GET /api/push` returns `{ "key": <public VAPID key or null> }`. No auth: the key is public by design.
- `POST /api/push` with `{ "subscription": <PushSubscription JSON> }` stores this device. `DELETE /api/push` with `{ "endpoint" }` removes it. Both need a device key (`Authorization: Bearer`), the same keys as `/api/tasks`. At most 20 subscriptions, https endpoints only.
- `POST /api/push-send` runs the reminder check. Device key required. `?force=1` skips the hour check and the once-per-hour limit, for testing. Responses: `{ sent, open }` or `{ sent: 0, open, why }` where `why` is `not_a_reminder_hour`, `already_sent`, `no_open_tasks` or `no_subscriptions`; `open` is always 0 for the first two, which don't read the task list. 503 when VAPID keys are missing.

Dead subscriptions (the push service answers 404 or 410) are removed on the next send.

## Set up

1. Generate VAPID keys once: `npx web-push generate-vapid-keys`.
2. In Vercel, set `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` (`mailto:you@example.com`). Optional: `REMIND_HOURS` (default `9,13,18`, local hours) and `REMIND_TZ` (default `America/New_York`). Redeploy.
3. Make a separate key for the scheduler (`node -e "console.log(crypto.randomBytes(32).toString('hex'))"`) and add it to `DRIFT_SYNC_KEYS` alongside your device keys. Revoking the scheduler later is just removing it from that list.
4. In the GitHub repo's Actions secrets, set `TEND_URL` (the deployed origin, no trailing slash) and `TEND_SCHEDULER_KEY`.
5. On the phone: Settings, save the sync key, then To-do reminders, Turn on. On iPhone, add tend to the home screen first (iOS 16.4 or later).

Test: run the workflow by hand from the Actions tab, or `curl -X POST -H "Authorization: Bearer $KEY" "$URL/api/push-send?force=1"`.

## Limits

- GitHub schedules can run late, so a reminder can arrive several minutes after the hour.
- Reminders go to every subscribed device at the same hours; there are no per-task due times.
- Habit reminders are separate and still fire only while tend is open.
