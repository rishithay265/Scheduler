# Scheduler

Bulk upload posts and publish them to Instagram and X at set times. A web app for planning, a separate worker for publishing, and an MCP server so AI agents can do the planning for you.

- Web app: Next.js (App Router, TypeScript), Tailwind, Supabase (Postgres, Auth, Storage)
- Worker: a plain Node process in `worker/` that publishes due posts. Nothing is published from a web request.
- MCP server: `/mcp` on the web app, for Claude, ChatGPT, Cursor and other agents

The platform rules this app follows (scopes, rate limits, media specs, pricing) are in [docs/platform-limits.md](docs/platform-limits.md), each with a link to the official page it came from.

## What it does

- Sign up, log in, and connect any number of Instagram (Business or Creator) and X accounts through OAuth.
- Bulk upload up to 100 images and videos, or import a CSV (`caption, media_filename, platform, account, date, time`). A preview table shows row-level errors before anything is saved. A sample CSV with 30 rows is at `/sample/sample-posts.csv`.
- Schedule at an exact time, or into recurring slots (for example 9 AM and 6 PM) that fill in order.
- Calendar and list views: edit, drag to another day, duplicate, delete, bulk actions.
- A caption per platform, with live character counts and media checks.
- History with status, a link to the live post, and the error reason.
- Email when a post fails or an account needs reconnecting.

## How publishing stays safe

- Times are stored in UTC with the user's IANA timezone, and shown in that timezone.
- The worker looks for due posts every minute and claims them with `SELECT ... FOR UPDATE SKIP LOCKED`, so two workers never take the same post.
- Just before the one call that cannot be undone (create post on X, `media_publish` on Instagram) the worker commits a marker. If the call times out or the worker dies after that marker, the result is unknown: the worker asks the platform whether the post exists. If that is still unclear the post goes to `needs_review` for you to settle in History. It is never retried blind.
- Temporary errors retry 3 times with backoff (1, 5, 15 minutes). Validation and auth errors do not retry. A rate limit defers the post without using up a retry.
- Tokens are refreshed before they expire under a row lock, and a rotated refresh token is saved in the same statement as the new access token.
- Usage is counted per account, and the worker holds a post back when the platform's limit is reached.
- OAuth tokens are encrypted at rest (AES-256-GCM, bound to the account id). They never reach the browser, the logs, or the MCP server's answers. Every user table has row-level security.

## Local setup

Needs Node 22 or later and a Supabase project.

```bash
npm install
cp .env.example .env.local     # fill it in, see below
npm run dev                    # web app on http://localhost:3000
npm run worker                 # the publishing worker, in a second terminal
```

### Database

Run the files in `supabase/migrations/` in order, either with the Supabase CLI (`supabase db push`) or by pasting each one into the SQL Editor:

1. `20261224000001_init.sql`: tables, row-level security, functions
2. `20261224000002_storage.sql`: the private `media` bucket and its policies
3. `20261224000003_connect_account.sql`: the function that saves a connected account
4. `20261224000004_service_role.sql`: the grants the server key needs to save a connected account

### Supabase Auth settings

Authentication > URL Configuration:

- Site URL: your app's URL (`http://localhost:3000` locally)
- Redirect URLs: add `<app url>/**`

Authentication > OAuth Server (needed only for the MCP server):

- Enable the OAuth 2.1 server
- Authorization path: `/oauth/consent`
- Allow dynamic client registration

## Environment variables

| Name | Used by | What it is |
| --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | web, worker | Project URL |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | web | Publishable key (`sb_publishable_...`) or the legacy anon key |
| `SUPABASE_SERVICE_ROLE_KEY` | web, worker | Secret key (`sb_secret_...`) or the legacy service_role key. Server only |
| `APP_URL` | web, worker | Public URL of the web app, no trailing slash. OAuth callbacks hang off it |
| `TOKEN_ENCRYPTION_KEY` | web, worker | 32 random bytes, base64: `openssl rand -base64 32`. Web and worker must share it. Losing it means every account has to reconnect |
| `X_CLIENT_ID`, `X_CLIENT_SECRET` | web, worker | OAuth 2.0 client of your X app |
| `META_APP_ID`, `META_APP_SECRET` | web, worker | App ID and App secret of your Meta app (App settings > Basic) |
| `INSTAGRAM_LOGIN_CONFIG_ID` | web | Configuration ID from the Meta app's "API setup with Unified login" page |
| `DATABASE_URL` | worker | Postgres connection string. On a host without IPv6 (Vercel, most container hosts) use Supabase's Session pooler string |
| `RESEND_API_KEY`, `ALERT_FROM_EMAIL` | worker | Email alerts through Resend. Leave empty to record alerts without sending |
| `EMAIL_ALERTS_CONFIGURED` | web | `true` once the worker can send, so Settings stops warning |
| `WORKER_POLL_INTERVAL_MS` | worker | How often to look for due posts. Default 60000 |
| `WORKER_CONCURRENCY` | worker | Posts published at once. Default 5 |
| `PORT` | worker | If set, the worker answers `GET /health` on it |
| `TEST_DATABASE_URL` | tests | Superuser URL of a throwaway Postgres 15+ |

Secrets stay in environment variables. `.env*` files are git-ignored.

## X developer app

1. In the X developer console, create a project and an app.
2. In the app's User authentication settings choose OAuth 2.0, app type "Web App, Automated App or Bot" (a confidential client), permissions Read and write.
3. Callback URI: `<APP_URL>/api/oauth/x/callback`. Website URL: your app's URL.
4. Copy the OAuth 2.0 Client ID and Client Secret into `X_CLIENT_ID` and `X_CLIENT_SECRET`. These are not the API key and secret.
5. X bills per call from prepaid credits, so the developer account needs credits before a post can go out. Current prices are in [docs/platform-limits.md](docs/platform-limits.md).

The app asks for `tweet.read tweet.write users.read media.write offline.access`. Each time you press Connect it adds the X account signed in to X in that browser, so switch accounts on x.com to add another one.

## Meta (Instagram) app

Meta stopped offering "Instagram login" to new apps in late 2026. This app uses the Unified login that replaced it.

1. At developers.facebook.com create an app with the use case "Manage messaging and content on Instagram". The app has to belong to a business portfolio.
2. Open Use cases, Customise, "API setup with Unified login". Press "Create new configuration" and create it from the template (General, system-user access token, never expires, Instagram account as the asset). Copy the Configuration ID into `INSTAGRAM_LOGIN_CONFIG_ID`.
3. On the same page register the redirect URL `<APP_URL>/api/oauth/instagram/callback`.
4. From App settings > Basic copy the App ID and App secret into `META_APP_ID` and `META_APP_SECRET`.
5. Until the app passes App Review it has Standard Access: only people with a role on the app can connect. Under App roles add each Instagram account as an Instagram Tester, then accept the invite inside Instagram (Settings > Apps and websites > Tester invites).

When you press Connect, Meta asks which Instagram accounts to share. Every account you tick is added, so one login can connect several. The app needs `instagram_basic` and `instagram_content_publish` and refuses the connection if either was not granted. The token Meta issues does not expire, so there is nothing to renew. If you set the configuration to 60-day tokens instead, the worker renews them in their last 15 days.

Accounts must be Business or Creator accounts. Instagram fetches media by URL, so the worker hands Meta a short-lived signed URL from Supabase Storage. Images must be JPEG.

## Deployment (Vercel)

The repository deploys to one Vercel project: the web app as functions, and the worker as a [Vercel Daemon](https://vercel.com/docs/daemons) built from `worker/Dockerfile`. Both are declared in `vercel.json`.

1. Import the repository in Vercel. The framework preset is Next.js and needs no build settings.
2. Add the environment variables above for Production. The daemon gets the same variables as the web app.
3. Set `APP_URL` to the production URL, then use that URL for the Supabase Site URL and the X and Meta callback URLs.
4. Deploy. Every push to the production branch builds the web app and the worker image, starts the new worker and stops the old one. For a moment both run. That is safe, because posts are claimed with row locks.
5. Check `https://<app>/api/health?deep=1` for which integrations are configured, and the project's Logs with source "daemon" for the worker. A healthy worker logs `worker started`.

Things to know:

- `vercel.json` pins functions and the worker to `dub1` (Dublin) because this project's database is in eu-west-1. Use the Vercel region nearest your Supabase project.
- Daemons read environment variables when a deployment starts. After changing one, redeploy.
- Daemons are in beta. On the Hobby plan a daemon stops once the team has used 420 GB-hours of memory in a month, which a 1 GB worker reaches around day 17. Pro has no monthly stop and bills for usage.
- Vercel has no IPv6, and Supabase's direct database host is IPv6 only. `DATABASE_URL` has to be the Session pooler string (Supabase > Connect > Session pooler).

### Running the worker somewhere else

The worker is an ordinary container and needs no inbound traffic:

```bash
docker build -f worker/Dockerfile -t scheduler-worker .
docker run --env-file .env scheduler-worker
```

Or without Docker: `npm run worker:build && npm run worker:start`. Any number of workers can run against the same database.

## MCP server for AI agents

The server is at `<APP_URL>/mcp` (`/MCP` works too). It speaks Streamable HTTP and is built on `mcp-handler` and the MCP TypeScript SDK v2.

To connect an agent, add a remote MCP server (a "custom connector" in Claude and ChatGPT) with that URL. The agent opens a browser page where you log in to Scheduler and allow it. No API key is involved.

Sign-in is OAuth 2.1, handled by your Supabase project's OAuth server, which is why it has to be enabled (see Supabase Auth settings above). The route checks the bearer token on every request and runs each tool through a Supabase client that carries that token, so row-level security applies: an agent can see and change only what its user can.

| Tool | What it does |
| --- | --- |
| `get_overview` | Timezone, current time, accounts, posting slots, counts by status, platform rules |
| `list_accounts` | Connected Instagram and X accounts and their state |
| `list_media` | The media library |
| `import_media_from_url` | Bring an image or video in from a public https URL (50 MB limit) |
| `create_upload_url` | Step 1 of a direct upload: a one-time URL the agent sends the file's bytes to with PUT |
| `finish_upload` | Step 2: check the uploaded file and add it to the media library |
| `list_posting_slots` | The recurring posting slots, with ids |
| `add_posting_slot` | Add a slot at a time of day, on chosen weekdays |
| `update_posting_slot` | Change a slot's time or days, or switch it off and on |
| `remove_posting_slot` | Delete a slot |
| `create_post` | A draft or scheduled post for one or more accounts, with per-account captions |
| `update_post` | Change a post that has not been published |
| `list_posts` | Posts by status or scheduled range, with live links and errors |
| `get_post` | One post with every publish attempt |
| `reschedule_post` | Move a post to a new time |
| `set_post_status` | Schedule drafts, or pull scheduled posts back to drafts |
| `duplicate_post` | Copy a post as a new draft |
| `delete_posts` | Delete posts |
| `retry_failed_target` | Send a failed post back to be published |

Times without an offset are read in the user's timezone. Tools never publish directly: they schedule, and the worker publishes.

A direct upload goes straight from the agent to Supabase Storage through a signed URL that lasts two hours, so the file never passes through the web app and its size is not bound by the host's request limit. `finish_upload` reads the real type from the file's bytes and removes anything that is not an accepted image or video. An agent that cannot send HTTP requests, such as a chat app on a phone, gets the address of the Media page instead, where the user adds files in the browser.

## Tests

```bash
npm test                 # unit tests, plus database tests when TEST_DATABASE_URL is set
npm run typecheck
npm run lint
```

The database tests need a throwaway Postgres 15+ and create and drop their own databases in it:

```bash
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres npm test
```

They cover CSV validation, timezone conversion, slot filling, two workers claiming the same post, retries, unknown publish results, worker restarts mid-publish, token refresh and rotation, usage limits, alerts, and the MCP server. Tests talk to a scripted stand-in for the platforms. The app itself has no mock mode: every account in it is a real connected account.

## Layout

```
src/app            pages, server actions, OAuth routes, /mcp, consent page
src/lib            shared logic: time, slots, CSV, validation, crypto, platform clients
src/lib/mcp        MCP tools, token check, URL media import, direct upload
worker             the publishing worker (claim, publish, reconcile, tokens, alerts)
supabase/migrations  schema, row-level security, functions
docs/platform-limits.md  the platform rules, with sources
tests              unit and database tests
```
