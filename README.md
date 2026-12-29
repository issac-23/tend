# tend

A quiet, local-first habit tracker. PWA — install it to your home screen, use it offline. Your data stays on your device unless you add a sync key (see below).

Every Sunday, open it up and have a real reflection conversation with Claude about your week. No API key, no charges — uses your free claude.ai account.

## Stack

- Vite + React + TypeScript
- Tailwind CSS
- Dexie (IndexedDB)

## Run locally

```bash
npm install
npm run dev
```

Open http://localhost:5173.

## Build

```bash
npm run build
npm run preview
```

## Deploy

Push to GitHub, import the repo at vercel.com — Vercel auto-detects Vite. No env vars.

## Add to home screen

- **Android Chrome**: ⋮ menu → Install app
- **iOS Safari**: Share button → Add to Home Screen
- **Desktop Chrome**: install icon in the address bar

## Data

Everything lives in IndexedDB on the device; with a sync key saved, parts of it are also copied to your private server. Export regularly from **Settings → Backup** so you don't lose it.

## Weekly reflection

1. Open **Weekly** (any day, but especially Sunday)
2. Tap **Reflect with Claude** — copies a prompt with your stats to clipboard, opens claude.ai in a new tab
3. Paste (Ctrl/Cmd+V or long-press), hit send
4. Talk it through. Ask Claude to write you a markdown summary for Obsidian at the end. Copy that out.

## To-do and drift sync

The **To-do** tab shows the same list as the drift desktop app. It works offline and syncs through `/api/tasks` (see `docs/sync-api.md`). Paste this device's key under **Settings, drift sync**; it is stored in this browser only. Without a key the tab still works, it just doesn't sync. To-dos are not part of the JSON backup, the server holds the shared copy.

## Share habits with a laptop

With a key saved, **Settings, Share habits with my laptop** sends the active habit names and the last 31 days to your private server (`/api/habits`) and brings ticks made on the laptop back; the newer change wins. It is off by default, and removing the key turns it off. Turn it on on one device only, because a second browser has its own habit list; if the server already has a list when this phone never shared one, nothing is shared until you choose **Use this phone's habits instead**. The switch covers only this: the weekly recap below goes out whenever a key is saved. See `docs/sync-api.md`.

## Weekly recap upload

While the app is open and a key is set, tend sends the current week's summary (Monday to Sunday, local time: habit names, days met, totals and notes) to `/api/weekly`, and the previous week once on the first open of a new week. A scheduled job on your laptop can then run `node scripts/fetch-weekly.mjs` to pull last week's summary as Markdown. See `docs/sync-api.md`. The Weekly page shows a quiet line with the time of the last upload; nothing is sent without a key. **Share habits with my laptop** does not affect it.

## Add tasks from claude.ai

A remote MCP connector at `/api/mcp` (OAuth-protected) lets Claude add and complete to-dos from the phone app. See `docs/mcp-connector.md`.

## To-do reminders while closed

Optional server-sent Web Push for open to-dos. See `docs/push-reminders.md`.
