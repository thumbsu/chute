# Install checklist for AI agents

[한국어](AGENT-SETUP.md)

This is the checklist a terminal-using AI agent (Claude Code, Codex, and so on) follows to install chute. The human-oriented guide is [SETUP.en.md](SETUP.en.md). Step numbers match SETUP. `<your-chute-domain>` is the address you will host chute at (for example `chute.example.com`).

Markers: **[Human]** steps must be done by the person, so stop and tell them what to do. **[Agent]** steps the agent runs itself.

## Rules (read first)

1. Never ask the person to send tokens, secret values, or the service token Secret in chat. Have them type values into `wrangler secret put` in their own terminal, or store them in a secret store such as 1Password. If they already pasted one into chat, do not use it; tell them to revoke it and make a new one.
2. Stop and ask the person for Cloudflare login and Access dashboard work. Do not try to click through it yourself.
3. Do not run commands that delete production data (dropping or deleting a DB, `DROP`, `DELETE`, emptying data, `wrangler delete`). Only apply migrations, in name order.
4. After each step, run its check command and show the output to the person before moving on. If the output contains values, mask them first.
5. `wrangler.jsonc` holds your own values. Do not commit it.
6. At the end, confirm `npm run doctor` shows 0 `FAIL`. Otherwise the install is not finished.

## Before you start: get the repository [Agent]

Skip this if you are already inside the chute repository folder. If you started from an empty folder, get it first.

```sh
git clone https://github.com/thumbsu/chute && cd chute
```

## 0. Check the basics [Agent]

```sh
node --version   # v24.2 or newer
npm --version
npm ci
```

Check: `node --version` is 24.2 or newer and `npm ci` finishes without errors. If not, stop and ask the person to install Node.

[Human] Ask the person whether they have a Cloudflare account and a domain on Cloudflare, and what address (`<your-chute-domain>`) to host chute at.

## 1. Make the config file [Agent]

```sh
test -e wrangler.jsonc && echo 'wrangler.jsonc already exists: do not overwrite' || cp wrangler.example.jsonc wrangler.jsonc
```

If `wrangler.jsonc` already exists, do not overwrite it (re-running must never wipe the existing settings). Skip this step, tell the person, and only check the `<your-...>` placeholders in the existing file. If the existing file has no `"assets"` line (installed before the example screen existed), add the `"assets": { "directory": "./public" }` line from `wrangler.example.jsonc` at the same place. If you just created it, replace `<your-chute-domain>` in `wrangler.jsonc` with the address the person chose. `<your-d1-database-id>` is filled in at step 2. Leave the `"assets": { "directory": "./public" }` line as it is (it serves the example screen at `/app/`).

Check: `grep -n '<your-' wrangler.jsonc | grep -v '^[0-9]*:[[:space:]]*//'` shows nothing but `<your-d1-database-id>` (that one line remains while the D1 is not created yet, and nothing is shown once it is). `grep -n '"assets"' wrangler.jsonc` prints one line. A `<your-...>` on a comment (`//`) line is just example text and does not count (the same rule as the `config.placeholder` line of `npm run doctor`).

## 2. Create D1 and apply migrations

[Human] If not logged in, ask the person to run `npx wrangler login` themselves and tell you when it is done.

[Agent] First check whether a D1 database already exists.

```sh
npx wrangler whoami
grep -n '"database_id"' wrangler.jsonc | grep -v '<your-' | grep -v '^[0-9]*:[[:space:]]*//'
```

- If a line prints (a real `database_id`, not a placeholder, is already there): do not run `d1 create`. `--update-config` overwrites the `database_name` and `database_id` of the existing `DB` binding with a new empty DB. Tell the person you are using the existing DB and go to "Apply only the missing migrations" below.
- If nothing prints (a fresh install): run this.

```sh
npx wrangler d1 create chute-db --binding DB --update-config
```

Check that the `DB` binding in `wrangler.jsonc` now has a `database_id`. If `<your-d1-database-id>` is still there, replace it with the printed id. Then apply every migration in name order.

```sh
(set -e; for f in migrations/*.sql; do npx wrangler d1 execute chute-db --remote --yes --file "$f" || { echo "failed: $f" >&2; exit 1; }; done)
```

**Apply only the missing migrations (existing DB)**: do not run the loop above as is. This repository does not use `wrangler d1 migrations apply`, so there is no applied-record table (`d1_migrations`), and re-running a file collides with tables that already exist (`wrangler d1 migrations apply` also has no record and would try to apply from 0001 again). Instead, read the `migrations.remote` line of `npm run doctor`. If it is `ok`, there is nothing to apply. If it is `FAIL`, apply only the missing files named in the `->` hint, in name order, and run doctor again to see `ok`. If it is `skip` (the remote schema could not be read) or `warn` (it matches no stage), do not go to step 4: stop and show that line to the person. Deploying new code without a confirmed schema can fail when it reads a column that is not there (apply a missing file with `npx wrangler d1 execute DB --remote --yes --file migrations/<missing file>`. `DB` is the binding name in `wrangler.jsonc`, so it points at the same DB even if the existing install's `database_name` differs, and it is the same target as the command `doctor` prints after `->`). With an existing DB, go to step 4 only when `migrations.remote` is `ok`.

Check: there is no `failed:` line and `grep -n '<your-' wrangler.jsonc | grep -v '^[0-9]*:[[:space:]]*//'` prints nothing (comment lines do not count). If it fails, show the file name to the person and stop (do not delete and recreate the DB).

## 3. Cloudflare Access [Human]

Stop and have the person do the following in the Cloudflare Zero Trust dashboard. The agent does not do it for them.

- Create one self-hosted application. Paths to protect (host is `<your-chute-domain>`): `/api/human/*`, `/api/admin/*`, `/oauth/authorize`, `/app/*`
- Two policies: one that allows their email, and a Service Auth policy that allows the service token
- Create one service token and keep its Client ID and Client Secret themselves (not pasted into chat).
- Do not put these paths in the Access application: `/mcp`, `/api/agent/*`, `/g/*`, `/guide/*`, `/api/app/*`, `/oauth/register`, `/oauth/token`, `/.well-known/*`, `/webhooks/slack`. In particular do not mix up `/app/*` (the screen, behind Access) and `/api/app/*` (app token, outside Access).
- The person should note the team domain (`<team>.cloudflareaccess.com`) and the application's AUD tag for step 5. These are settings, not passwords, but have them type them into the step 5 prompt instead of chat.

Continue when the person says they are done.

## 4. First deploy [Agent]

```sh
npm run typecheck
npm test
npx wrangler deploy
```

Check: all three commands succeed and `deploy` shows `<your-chute-domain>`. Always add secrets after deploying (adding them before can finish without storing the value).

## 5. Secrets [Human]

Stop and have the person run these one by one in their own terminal and type the values in themselves. Do not take values in chat. The person's terminal may not be in the repository folder, so the agent gives them the absolute path of the repository.

```sh
cd <path to the repository>
npx wrangler secret put ACCESS_TEAM_DOMAIN
npx wrangler secret put ACCESS_AUD
npx wrangler secret put ALLOWED_HUMAN_EMAIL
npx wrangler secret put ACCESS_SERVICE_TOKEN_ID
```

- `ALLOWED_HUMAN_EMAIL` is needed to log in to the example screen (`/app/`).
- Only if you use a webhook (`mcp_events`) leader, also add `SUBSCRIPTION_ENC_KEY` (a value made with `openssl rand -base64 32`).

[Agent] When the person says they are done, check names only (values are not shown).

```sh
npx wrangler secret list
```

Check: the names above are in the list.

## 6. Register the first leader [Human]

The commands in this step (`add`, `eligible`, `leader`, `agents`) need the service token (`CF_ACCESS_CLIENT_*`). To keep secret values out of the agent's shell, the person runs all of them in their own terminal. The agent stops, gives the instructions below, and only checks the `agents` result the person shows.

In their own terminal the person goes to the repository folder and sets the environment variables. Do not put the Secret in chat; use the shell environment or something like `op run`.

```sh
cd <path to the repository>
export CHUTE_URL=https://<your-chute-domain>
export CF_ACCESS_CLIENT_ID=<service token Client ID>
export CF_ACCESS_CLIENT_SECRET=<service token Client Secret>
```

Agent id rules (for `<leader-id>` and `<worker-id>`): 1 to 64 characters, only ASCII letters, digits, `_` and `-` (no Korean, spaces or `@`). `human`, `system` and `leader` are reserved and cannot be used, and an id also cannot equal another enabled agent's display name. Examples: leader `anokong`, worker `hachi`. The display name can be changed later; the id cannot.

First look at the agents that are already registered. When you reinstall and an id you meant to use is already there and enabled (`enabled` 1), skip `add` for that id. A disabled id (`enabled` 0) cannot be turned back on, so `add` a new id instead (`add` with the same id prints `{"error":"already_exists"}` and no token).

```sh
node src/cli/chute.ts agents
```

The response of `add` prints a token once, so put it straight into a secret store. The agent does not read that output. Mark the leader `eligible`, then promote it with `leader`.

```sh
node src/cli/chute.ts add <leader-id> mcp_pull
node src/cli/chute.ts add <worker-id> rest
node src/cli/chute.ts eligible <leader-id> 1
node src/cli/chute.ts leader <leader-id>
node src/cli/chute.ts agents
```

[Agent] Only check that the `agents` result the person showed (it contains no tokens) lists the leader and worker to use as enabled (`enabled` 1), with the leader in the `leader` role. If a token is lost, the person reissues it with `node src/cli/chute.ts token <id>` (the old token is revoked).

## 7. Optional features [Human]

Do Slack and mail wake only when needed. Creating the app, entering secrets, and verifying Email Routing are the person's job. Follow step 7 of [SETUP.en.md](SETUP.en.md). If it was not requested, say you are skipping it.

## 8. Verify the install [Agent]

```sh
curl -i https://<your-chute-domain>/.well-known/oauth-protected-resource
npm run doctor
```

Check:

- `curl` returns 200 with JSON and a `Chute-Contract` response header.
- `npm run doctor` is read-only. Each line starts with `[ ok ]`, `[warn]`, `[FAIL]` or `[skip]`, and the last line is `요약: ok N, warn N, fail N, skip N` (the summary line is printed in Korean). `fail` must be 0. Follow the `->` hint under a `FAIL` line, fix it, and run again.
- Without `wrangler login`, the remote checks are `skip`ped. Ask the person to log in and run it again.
- The service token check (`cli.auth`) runs only in a shell that has `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`. These values are not given to the agent, so in the agent's shell only that check being `skip`ped is normal. The person can run `npm run doctor` once more in their own terminal from step 6 and confirm `cli.auth` is `ok`.

[Human] Finally open `https://<your-chute-domain>/app/` in a browser and confirm the screen appears after the Access login.

## Before you finish

Summarize for the person: the address you installed, the summary line of `npm run doctor`, and what is left for them (optional features, keeping the tokens). Do not put secrets or tokens in the summary.
