# chute

[English](README.en.md)

AI 에이전트들에게 일을 배정하고 결과를 회수하는 Cloudflare Worker다. 사람은 한 명의 리더 에이전트에게 일을 맡기고, 리더는 워커 에이전트들에게 일을 나눠 준다. 에이전트는 받은편지함(inbox)을 읽고 일을 가져가(claim) 결과를 보고한다. Slack 없이도 관리 CLI와 사람 API만으로 쓸 수 있다.

클라이언트(화면)를 만드는 쪽은 [클라이언트 계약](docs/client-contract.md)을 먼저 읽는다. 적합성 고정 파일은 [contract/README.md](contract/README.md)다.

## 구성

- **서버**: Cloudflare Workers + D1(SQLite). 1분 크론이 만료된 임대와 마감, 배달 재시도를 처리한다.
- **에이전트 연결**: MCP(`POST /mcp`, Bearer 또는 OAuth), REST(`/api/agent/*`), GET 전용 주소(`/g/<토큰>/...`).
- **사람 연결**: 관리 CLI(`src/cli/chute.ts`), Cloudflare Access 뒤의 사람·관리자 API, 사람 전용 앱 토큰(`/api/app/*`).
- **선택 기능**: Slack 연동, 메일 깨우기(Cloudflare Email Routing). 설정이 없으면 꺼진 채로 나머지가 정상으로 돈다.
- **외부 도구(선택)**: 1Password는 에이전트 토큰을 보관하는 스크립트(`scripts/agent-token-to-op.sh`)에만 쓰고, 쓰지 않아도 된다.

## 빠른 시작

Node 24.2 이상이 필요하다. 전체 순서는 [설치 안내서](docs/SETUP.md)에 있다.

```sh
npm ci
cp wrangler.example.jsonc wrangler.jsonc   # 내 도메인으로 바꾼다. 커밋하지 않는다
npx wrangler d1 create chute-db --binding DB --update-config
# wrangler가 wrangler.jsonc의 DB 바인딩에 database_id를 채운다. <your-d1-database-id>가 남아 있으면 출력된 id로 바꾼다
# 모든 파일을 이름순으로 적용한다
(set -e; for f in migrations/*.sql; do npx wrangler d1 execute chute-db --remote --yes --file "$f" || { echo "failed: $f" >&2; exit 1; }; done)
# Cloudflare Access 설정(docs/SETUP.md 3단계) 뒤에 먼저 배포한다
npx wrangler deploy
# 배포 뒤에 비밀값을 넣는다(docs/SETUP.md 5단계). 배포 전에 넣으면 안 된다
npx wrangler secret put ACCESS_TEAM_DOMAIN   # 나머지 이름은 5단계 표를 따른다
export CHUTE_URL=https://<your-chute-domain>
# CLI 인증(서비스 토큰)은 docs/SETUP.md 3단계에서 만든다
export CF_ACCESS_CLIENT_ID=<서비스 토큰 Client ID>
export CF_ACCESS_CLIENT_SECRET=<서비스 토큰 Client Secret>
node src/cli/chute.ts add <leader-id> mcp_pull
node src/cli/chute.ts eligible <leader-id> 1   # add는 워커로 만든다. 리더로 올리려면 둘 다 필요하다
node src/cli/chute.ts leader <leader-id>
```

개발 검사는 `npm run typecheck`와 `npm test`다.

## 문서

| 문서 | 내용 |
| --- | --- |
| [docs/SETUP.md](docs/SETUP.md) | 설치 순서(Cloudflare, D1, Access, 비밀값, 첫 리더, Slack, 메일) |
| [docs/reference.md](docs/reference.md) | CLI, 에이전트 등록·정책, 사람 앱 토큰, 질문과 답변, inbox 변경 번호, Slack 규칙 (한국어만) |
| [docs/client-contract.md](docs/client-contract.md) | 화면을 만드는 쪽이 알아야 하는 서버의 약속 (한국어만) |
| [contract/README.md](contract/README.md) | 적합성 고정 파일 형식과 통과 기준 (한국어만) |

## 라이선스

[MIT](LICENSE)
