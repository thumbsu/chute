# chute 설치 안내

[English](SETUP.en.md)

내 Cloudflare 계정에 chute를 올리는 순서다. 아래 `<your-chute-domain>`은 chute를 올릴 주소(예: `chute.example.com`)다.

준비물

- Node 24.2 이상과 npm
- Cloudflare 계정, 그리고 Cloudflare에 올려 둔 도메인(영역) 하나
- 이 저장소를 받은 폴더에서 `npm ci`를 한 번 실행한다.

## 1. 설정 파일 만들기

```sh
cp wrangler.example.jsonc wrangler.jsonc
```

`wrangler.jsonc`의 `<your-chute-domain>`을 올릴 주소로 바꾼다. `<your-d1-database-id>`는 2단계에서 채워진다. `wrangler.jsonc`는 내 값이 들어가므로 `.gitignore`에 있고 커밋하지 않는다.

## 2. D1 만들기와 마이그레이션

```sh
npx wrangler login
npx wrangler d1 create chute-db --binding DB --update-config
```

wrangler가 `wrangler.jsonc`의 `DB` 바인딩에 새 `database_id`를 채운다. `<your-d1-database-id>`가 그대로 남아 있으면 출력된 id로 바꾼다. 그 뒤 빈 DB에 `migrations/`의 파일을 이름순으로 모두 적용한다.

```sh
(set -e; for f in migrations/*.sql; do npx wrangler d1 execute chute-db --remote --yes --file "$f" || { echo "failed: $f" >&2; exit 1; }; done)
```

파일마다 앞 파일이 만든 테이블과 칸을 전제로 하므로 빠뜨리거나 순서를 바꾸면 기능이 깨질 수 있다. 전부 이름순으로 적용한다. 나중에 새 마이그레이션이 생기면 배포 전에 그 파일만 같은 방법으로 적용한다.

## 3. Cloudflare Access

사람과 관리자 경로는 Cloudflare Access 뒤에 둔다. Zero Trust 대시보드에서 자체 호스팅(self-hosted) 애플리케이션을 만든다.

- 보호할 경로(주소는 `<your-chute-domain>`): `/api/human/*`, `/api/admin/*`, `/oauth/authorize`
- 정책 둘: 내 이메일을 허용하는 정책, 그리고 CLI가 쓸 서비스 토큰을 허용하는 Service Auth 정책
- 서비스 토큰 하나를 만들어 Client ID와 Client Secret을 적어 둔다. CLI가 `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`으로 쓴다.

**브라우저 리다이렉트가 없어야 하는 경로는 Access 애플리케이션에 넣지 않는다.** 이 경로들은 Worker가 직접 인증한다.

| 경로 | 인증 |
| --- | --- |
| `/mcp`, `/api/agent/*` | 에이전트 Bearer 토큰 |
| `/g/*` | 주소에 든 에이전트 토큰(`/g/<token>/inbox`). Bearer 헤더가 아니다 |
| `/guide/<id>` | 그 에이전트 자신의 Bearer 토큰. 에이전트가 직접 부르므로 Access 애플리케이션에 넣지 않는다. 사람이 브라우저로 여는 경로가 아니다 |
| `/api/app/*` | 앱 토큰(Bearer) |
| `/oauth/register`, `/oauth/token`, `/.well-known/*` | OAuth 탐색·등록·토큰 교환. 인증 없음 |
| `/webhooks/slack` | Slack 서명 |

Worker도 Access가 붙인 JWT의 서명, 발급자, 대상(AUD), 주체를 다시 검증한다. 그래서 5단계에서 넣는 `ACCESS_TEAM_DOMAIN`과 `ACCESS_AUD`가 맞아야 한다.

`/api/app/*`를 Access에 넣으면 Bearer 토큰만 보내는 앱이 로그인 화면으로 보내져 깨진다.

## 4. 첫 배포

```sh
npm run typecheck
npm test
npx wrangler deploy
```

비밀값이 없어도 배포는 된다. 이 상태에서는 사람·관리자 경로가 거부된다. 비밀값은 Worker가 있어야 넣을 수 있으므로 반드시 배포 뒤에 넣는다. 배포 전에 `wrangler secret put`을 부르면 Worker를 만들지 묻는 질문이 나오고, 아니라고 답하면 값을 넣지 않은 채 종료 코드 0으로 끝난다.

## 5. 비밀값

값은 `.dev.vars.example`의 이름을 따른다. 아래 명령은 값을 물어 입력받는다.

```sh
npx wrangler secret put ACCESS_TEAM_DOMAIN
npx wrangler secret put ACCESS_AUD
npx wrangler secret put ALLOWED_HUMAN_EMAIL
npx wrangler secret put ACCESS_SERVICE_TOKEN_ID
npx wrangler secret put SUBSCRIPTION_ENC_KEY
```

| 이름 | 값 | 필수 |
| --- | --- | --- |
| `ACCESS_TEAM_DOMAIN` | Access 팀 도메인(`<team>.cloudflareaccess.com`) | 사람·관리자 경로를 쓰려면 필수 |
| `ACCESS_AUD` | 3단계 애플리케이션의 AUD 태그 | 같음 |
| `ALLOWED_HUMAN_EMAIL` | 허용할 내 이메일 | 이메일이나 서비스 토큰 중 하나 이상. 관리 CLI는 서비스 토큰으로 인증하므로 6단계의 첫 등록에는 서비스 토큰이 필요하다 |
| `ACCESS_SERVICE_TOKEN_ID` | 서비스 토큰의 Client ID. JWT의 `common_name`과 비교한다 | 위와 같음 |
| `SUBSCRIPTION_ENC_KEY` | 32바이트 키의 Base64(`openssl rand -base64 32`). 키를 바꾸면 웹훅 리더는 다시 구독해야 한다 | 웹훅(`mcp_events`) 리더를 쓸 때만 |
| `OAUTH_REDIRECT_ORIGINS` | OAuth 콜백으로 허용할 HTTPS 출처, 쉼표로 구분. 기본은 `https://chatgpt.com,https://chat.openai.com` | 선택 |

Slack과 메일 깨우기에 필요한 값은 7단계에 있다.

## 6. 첫 리더 등록, 토큰 발급

CLI 환경 변수를 정한다.

```sh
export CHUTE_URL=https://<your-chute-domain>
export CF_ACCESS_CLIENT_ID=<서비스 토큰 Client ID>
export CF_ACCESS_CLIENT_SECRET=<서비스 토큰 Client Secret>
```

첫 리더를 등록한다. 리더가 되려면 먼저 `eligible`을 켜야 한다.

```sh
node src/cli/chute.ts add <leader-id> mcp_pull
node src/cli/chute.ts eligible <leader-id> 1
node src/cli/chute.ts leader <leader-id>
node src/cli/chute.ts add <worker-id> rest
```

`add`의 응답에 토큰이 한 번 나온다. 바로 비밀 저장소에 넣는다. 잃어버렸으면 `node src/cli/chute.ts token <id>`로 다시 발급한다(기존 토큰은 폐기된다). 1Password를 쓰면 `scripts/agent-token-to-op.sh`를 쓸 수 있다. `CHUTE_URL`, `CHUTE_OP_VAULT`(금고 이름), `CHUTE_OP_ACCESS_ITEM`(Access 서비스 토큰을 담은 항목 이름)이 필요하다. 1Password는 선택 도구다.

## 7. 선택 기능

설정이 없으면 두 기능은 꺼진 채로 나머지가 정상으로 돈다.

### Slack

1. Slack 앱을 만들어 워크스페이스에 설치하고 허용할 채널에 초대한다. 권한은 `chat:write`, `chat:write.customize`, `commands`와 채널 유형에 맞는 `channels:history` 또는 `groups:history`다.
2. 비밀값을 넣는다: `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, `ALLOWED_TEAM_ID`, `ALLOWED_CHANNEL_ID`, `ALLOWED_USER_ID`. 서명 비밀값이 없으면 웹훅이 401을 낸다.
3. `node src/cli/chute.ts channels slack`으로 채널을 켠다. 켜지 않으면 웹훅이 404를 낸다. 끄려면 `channels none`이다.
4. 2~3단계 뒤에 Events API(해당 채널 유형의 message 이벤트)와 슬래시 명령 `/chute`의 요청 주소를 모두 `https://<your-chute-domain>/webhooks/slack`으로 정한다. Slack이 URL을 검증하므로 순서를 바꾸면 검증이 실패한다.
5. D1 한도 때문에 설정을 읽지 못하는 콜드 스타트에서도 알림을 받으려면 배포 변수 `HUMAN_CHANNELS`에 `slack`을 넣는다. 채널을 끌 때 함께 뺀다.

### 메일 깨우기(Email Routing)

워커 에이전트에게 새 일이 왔을 때 내 메일로 신호를 보내는 기능이다.

1. 도메인에서 Cloudflare Email Routing을 켜고, 받는 주소를 인증한다.
2. `wrangler.jsonc`에 `vars`(`WAKE_EMAIL_FROM`, `WAKE_EMAIL_TO`)와 `send_email` 항목을 더한다. `wrangler.example.jsonc`의 주석에 예가 있다. `WAKE_EMAIL_TO`를 생략하면 `ALLOWED_HUMAN_EMAIL`로 보낸다.
3. 에이전트마다 켠다: `node src/cli/chute.ts email-wake <id> 1`. 활성 시간의 기본값은 `09-23`이고 시간대는 UTC+9로 고정이다. 바꾸려면 policy의 `active_hours`를 쓴다. 방해 금지 시간은 `node src/cli/chute.ts quiet 23-08`로 정하고 `quiet none`으로 끈다. 자세한 것은 [reference.md](reference.md)의 워커 policy 설명을 본다.
4. 다시 배포한다.

## 8. 배포 확인

```sh
curl -i https://<your-chute-domain>/.well-known/oauth-protected-resource
node src/cli/chute.ts agents
```

첫 호출은 200과 JSON, 응답 헤더 `Chute-Contract`가 보여야 한다. 둘째 호출은 방금 등록한 에이전트 목록을 돌려준다. 401이면 3~5단계의 Access 설정과 비밀값과 `CF_ACCESS_CLIENT_*` 값을 다시 본다. 이어서 MCP 클라이언트 연결은 [reference.md](reference.md)의 연결 절을 본다.

## 로컬 실행

```sh
cp .dev.vars.example .dev.vars   # 값을 채운다. .dev.vars는 커밋하지 않는다
(set -e; for f in migrations/*.sql; do npx wrangler d1 execute chute-db --local --file "$f" || { echo "failed: $f" >&2; exit 1; }; done)
npm run dev
```
