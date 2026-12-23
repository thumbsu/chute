# chute

[한국어](README.md)

A Cloudflare Worker that assigns work to AI agents and collects their results. A person gives work to one leader agent, and the leader splits it among worker agents. Agents read their inbox, claim work, and report results. It works with only the admin CLI and the human API, without Slack.

If you build a client (UI), read the [client contract](docs/client-contract.md) first. The conformance fixtures are described in [contract/README.md](contract/README.md). Both are in Korean only.

## Architecture

- **Server**: Cloudflare Workers + D1 (SQLite). A one-minute cron handles expired leases, deadlines, and delivery retries.
- **Agent connections**: MCP (`POST /mcp`, Bearer or OAuth), REST (`/api/agent/*`), GET-only URLs (`/g/<token>/...`).
- **Human connections**: the admin CLI (`src/cli/chute.ts`), human and admin APIs behind Cloudflare Access, and app-only tokens (`/api/app/*`).
- **Optional features**: Slack integration and email wake (Cloudflare Email Routing). Without their settings they stay off and everything else works.
- **Optional tool**: 1Password is used only by the script that stores agent tokens (`scripts/agent-token-to-op.sh`). You do not need it.

## Quick start

Requires Node 24.2 or later. The full procedure is in the [setup guide](docs/SETUP.en.md).

```sh
npm ci
cp wrangler.example.jsonc wrangler.jsonc   # replace with your domain. Do not commit it
npx wrangler d1 create chute-db --binding DB --update-config
# wrangler fills database_id on the DB binding in wrangler.jsonc. If <your-d1-database-id> is still there, replace it with the printed id
# apply every file in name order
(set -e; for f in migrations/*.sql; do npx wrangler d1 execute chute-db --remote --yes --file "$f" || { echo "failed: $f" >&2; exit 1; }; done)
# after configuring Cloudflare Access (step 3 of docs/SETUP.en.md), deploy first
npx wrangler deploy
# add secrets after the deploy (step 5 of docs/SETUP.en.md), never before it
npx wrangler secret put ACCESS_TEAM_DOMAIN   # the other names are in the step 5 table
export CHUTE_URL=https://<your-chute-domain>
# CLI auth (service token) is created in step 3 of docs/SETUP.en.md
export CF_ACCESS_CLIENT_ID=<service token Client ID>
export CF_ACCESS_CLIENT_SECRET=<service token Client Secret>
node src/cli/chute.ts add <leader-id> mcp_pull
node src/cli/chute.ts eligible <leader-id> 1   # add creates a worker; both steps are needed to make it leader
node src/cli/chute.ts leader <leader-id>
```

Checks for development: `npm run typecheck` and `npm test`.

## Documentation

| Document | Contents |
| --- | --- |
| [docs/SETUP.en.md](docs/SETUP.en.md) | Setup steps (Cloudflare, D1, Access, secrets, first leader, Slack, email) |
| [docs/reference.md](docs/reference.md) | CLI, agent registration and policy, app tokens, questions and replies, inbox change numbers, Slack rules (Korean only) |
| [docs/client-contract.md](docs/client-contract.md) | What the server promises to client authors (Korean only) |
| [contract/README.md](contract/README.md) | Conformance fixture format and pass criteria (Korean only) |

## License

[MIT](LICENSE)
