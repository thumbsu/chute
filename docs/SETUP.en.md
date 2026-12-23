# chute setup guide

[한국어](SETUP.md)

Steps to deploy chute to your own Cloudflare account. `<your-chute-domain>` below is the address you will serve chute from (for example `chute.example.com`).

Prerequisites

- Node 24.2 or later, and npm
- A Cloudflare account and one domain (zone) already on Cloudflare
- Run `npm ci` once in the folder where you cloned this repository.

## 1. Create the config file

```sh
cp wrangler.example.jsonc wrangler.jsonc
```

Replace `<your-chute-domain>` in `wrangler.jsonc` with your address. `<your-d1-database-id>` is filled in step 2. `wrangler.jsonc` holds your own values, so it is listed in `.gitignore` and must not be committed.

## 2. Create D1 and apply migrations

```sh
npx wrangler login
npx wrangler d1 create chute-db --binding DB --update-config
```

wrangler fills the new `database_id` on the `DB` binding in `wrangler.jsonc`. If `<your-d1-database-id>` is still there, replace it with the printed id. Then apply every file in `migrations/` to the empty database, in name order.

```sh
(set -e; for f in migrations/*.sql; do npx wrangler d1 execute chute-db --remote --yes --file "$f" || { echo "failed: $f" >&2; exit 1; }; done)
```

Each file builds on the tables and columns created by earlier ones, so skipping a file or changing the order can break features. Apply all of them in name order. When a new migration appears later, apply just that file the same way before you deploy.

## 3. Cloudflare Access

Keep the human and admin paths behind Cloudflare Access. In the Zero Trust dashboard, create a self-hosted application.

- Paths to protect (host is `<your-chute-domain>`): `/api/human/*`, `/api/admin/*`, `/oauth/authorize`
- Two policies: one that allows your email, and a Service Auth policy that allows the service token the CLI uses
- Create one service token and note its Client ID and Client Secret. The CLI reads them as `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`.

**Do not put paths that must not trigger a browser redirect into the Access application.** The Worker authenticates these itself.

| Path | Authentication |
| --- | --- |
| `/mcp`, `/api/agent/*` | Agent Bearer token |
| `/g/*` | Agent token in the URL path (`/g/<token>/inbox`), not a Bearer header |
| `/guide/<id>` | That agent's own Bearer token. Agents call it directly, so do not put it in the Access application. It is not a path for a person to open in a browser |
| `/api/app/*` | App token (Bearer) |
| `/oauth/register`, `/oauth/token`, `/.well-known/*` | OAuth discovery, registration, token exchange. No authentication |
| `/webhooks/slack` | Slack signature |

The Worker also re-verifies the signature, issuer, audience (AUD), and subject of the JWT that Access attaches. So `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` you set in step 5 must match.

If you put `/api/app/*` into Access, apps that send only a Bearer token get redirected to a login page and break.

## 4. First deploy

```sh
npm run typecheck
npm test
npx wrangler deploy
```

The deploy works without secrets. Until you add them, the human and admin paths are rejected. Secrets can only be added once the Worker exists, so always add them after deploying. If you run `wrangler secret put` before the first deploy, it asks whether to create the Worker, and if you answer no it stores nothing and still exits with code 0.

## 5. Secrets

Names follow `.dev.vars.example`. Each command prompts for the value.

```sh
npx wrangler secret put ACCESS_TEAM_DOMAIN
npx wrangler secret put ACCESS_AUD
npx wrangler secret put ALLOWED_HUMAN_EMAIL
npx wrangler secret put ACCESS_SERVICE_TOKEN_ID
npx wrangler secret put SUBSCRIPTION_ENC_KEY
```

| Name | Value | Required |
| --- | --- | --- |
| `ACCESS_TEAM_DOMAIN` | Access team domain (`<team>.cloudflareaccess.com`) | Required to use human and admin paths |
| `ACCESS_AUD` | AUD tag of the step 3 application | Same |
| `ALLOWED_HUMAN_EMAIL` | Your email to allow | At least one of email or service token. The admin CLI authenticates with the service token, so the first registration in step 6 needs one |
| `ACCESS_SERVICE_TOKEN_ID` | Client ID of the service token. Compared with the JWT `common_name` | Same as above |
| `SUBSCRIPTION_ENC_KEY` | Base64 of a 32-byte key (`openssl rand -base64 32`). If you change it, webhook leaders must subscribe again | Only if you use webhook (`mcp_events`) leaders |
| `OAUTH_REDIRECT_ORIGINS` | Allowed HTTPS origins for OAuth callbacks, comma-separated. Default is `https://chatgpt.com,https://chat.openai.com` | Optional |

Values for Slack and email wake are in step 7.

## 6. Register the first leader, issue tokens

Set the CLI environment variables.

```sh
export CHUTE_URL=https://<your-chute-domain>
export CF_ACCESS_CLIENT_ID=<service token Client ID>
export CF_ACCESS_CLIENT_SECRET=<service token Client Secret>
```

Register the first leader. An agent must be marked `eligible` before it can become leader.

```sh
node src/cli/chute.ts add <leader-id> mcp_pull
node src/cli/chute.ts eligible <leader-id> 1
node src/cli/chute.ts leader <leader-id>
node src/cli/chute.ts add <worker-id> rest
```

The response of `add` shows the token once. Store it in your secret store right away. If you lose it, run `node src/cli/chute.ts token <id>` to issue a new one (the old token is revoked). If you use 1Password, `scripts/agent-token-to-op.sh` can do this. It needs `CHUTE_URL`, `CHUTE_OP_VAULT` (vault name), and `CHUTE_OP_ACCESS_ITEM` (name of the item that holds the Access service token). 1Password is optional.

## 7. Optional features

Without their settings, these two features stay off and everything else works normally.

### Slack

1. Create a Slack app, install it in your workspace, and invite it to the allowed channel. Scopes: `chat:write`, `chat:write.customize`, `commands`, and `channels:history` or `groups:history` for the channel type.
2. Set the secrets: `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, `ALLOWED_TEAM_ID`, `ALLOWED_CHANNEL_ID`, `ALLOWED_USER_ID`. Without the signing secret the webhook returns 401.
3. Turn the channel on with `node src/cli/chute.ts channels slack`. While it is off the webhook returns 404. Turn it off with `channels none`.
4. After steps 2-3, set both the Events API request URL (the message event for that channel type) and the `/chute` slash command request URL to `https://<your-chute-domain>/webhooks/slack`. Slack verifies the URL, so doing this earlier fails the verification.
5. To receive notifications even on a cold start where the D1 setting cannot be read (for example when the D1 quota is exhausted), put `slack` in the deploy variable `HUMAN_CHANNELS`. Remove it when you turn the channel off.

### Email wake (Email Routing)

Sends a signal to your mailbox when a worker agent has new work.

1. Turn on Cloudflare Email Routing for the domain and verify the destination address.
2. Add `vars` (`WAKE_EMAIL_FROM`, `WAKE_EMAIL_TO`) and a `send_email` entry to `wrangler.jsonc`. The comments in `wrangler.example.jsonc` show an example. If you omit `WAKE_EMAIL_TO`, mail goes to `ALLOWED_HUMAN_EMAIL`.
3. Enable it per agent: `node src/cli/chute.ts email-wake <id> 1`. The default active hours are `09-23`, and the time zone is fixed at UTC+9. To change them, set the policy `active_hours`. Set quiet hours with `node src/cli/chute.ts quiet 23-08` and turn them off with `quiet none`. See the worker policy description in [reference.md](reference.md) (Korean only) for details.
4. Deploy again.

## 8. Verify the deployment

```sh
curl -i https://<your-chute-domain>/.well-known/oauth-protected-resource
node src/cli/chute.ts agents
```

The first call should return 200 with JSON and a `Chute-Contract` response header. The second returns the agents you just registered. On 401, recheck the Access settings and secrets from steps 3 to 5 and the `CF_ACCESS_CLIENT_*` values. To connect an MCP client next, see the connection section of [reference.md](reference.md) (Korean only).

## Run locally

```sh
cp .dev.vars.example .dev.vars   # fill in values. Do not commit .dev.vars
(set -e; for f in migrations/*.sql; do npx wrangler d1 execute chute-db --local --file "$f" || { echo "failed: $f" >&2; exit 1; }; done)
npm run dev
```
