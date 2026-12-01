# MCP connector (add tasks from claude.ai)

`/api/mcp` is a remote MCP server that lets Claude, including the phone app, read and add to the same task list as drift and the To-do tab. Tools: `add_task`, `list_tasks`, `set_task_status`. There is no delete. It writes through the same store as `/api/tasks`, so drift and tend pick changes up on their next sync.

## Auth

OAuth 2.1, single user, no secret in the URL. claude.ai discovers the endpoints itself:

- `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server` (rewritten in `vercel.json` onto `api/oauth.ts`)
- `POST /api/oauth/register`: dynamic client registration. Only `claude.ai` and `claude.com` callbacks (and loopback) are accepted; set `OAUTH_REDIRECT_HOSTS` (comma separated) to change that. 20 registrations per hour.
- `GET/POST /api/oauth/authorize`: a login page that asks for the passphrase. PKCE with S256 is required. Five wrong passphrases lock the page for 15 minutes.
- `POST /api/oauth/token`: authorization codes are single use. Access tokens last 1 hour. Refresh tokens last 60 days and rotate on every use, so a stolen, already-used refresh token is dead.

Tokens, codes and clients are stored in the same Redis under `oauth:` keys, tokens and codes only as SHA-256 hashes.

## Set up

1. Sync must already work (Redis connected, see `sync-api.md`).
2. Set `DRIFT_OAUTH_PASSPHRASE` in the Vercel project, 12 or more characters, and redeploy. Without it the login page answers 503.
3. In claude.ai: Settings, Connectors, Add custom connector, enter `https://<your-deployment>/api/mcp`. Sign in with the passphrase when asked.

Optional: `PUBLIC_URL` pins the address used in the metadata (for a custom domain).

## Revoking access

Change the passphrase, then delete the `oauth:*` keys in Redis. That invalidates every client, access token and refresh token. The connector then has to be signed in again.

## Limits to know

- The passphrase lockout is global, so someone guessing wrong five times can block your own sign-in for 15 minutes. Existing connections keep working because they refresh without the passphrase.
- Responses are plain JSON, with no streaming.
