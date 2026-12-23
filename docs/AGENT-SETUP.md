# AI 에이전트용 설치 체크리스트

[English](AGENT-SETUP.en.md)

이 문서는 터미널을 쓰는 AI 에이전트(Claude Code, Codex 등)가 chute를 설치할 때 따르는 체크리스트다. 사람용 설명은 [SETUP.md](SETUP.md)에 있다. 단계 번호는 SETUP.md와 같다. `<your-chute-domain>`은 chute를 올릴 주소(예: `chute.example.com`)다.

표시: **[사람]** 은 사람이 해야 하는 단계라 멈추고 할 일을 알린다. **[에이전트]** 는 에이전트가 직접 실행한다.

## 규칙 (먼저 읽는다)

1. 사람에게 토큰, 비밀값, 서비스 토큰의 Secret을 채팅으로 달라고 하지 않는다. 사람이 자기 터미널에서 `wrangler secret put`에 직접 입력하거나 1Password 같은 비밀 저장소에 넣게 안내한다. 이미 채팅에 붙여 넣었다면 쓰지 말고 폐기하고 다시 만들라고 알린다.
2. Cloudflare 로그인과 Access 화면 작업은 사람에게 멈추고 요청한다. 대신 눌러 보려 하지 않는다.
3. 운영 데이터를 지우는 명령(DB 삭제, `DROP`, `DELETE`, 데이터 비우기, `wrangler delete`)을 쓰지 않는다. 마이그레이션은 이름순으로 적용만 한다.
4. 단계마다 확인 명령을 실행하고 그 출력 결과를 사람에게 보여 준 뒤 다음 단계로 간다. 출력에 값이 섞여 있으면 가리고 보여 준다.
5. `wrangler.jsonc`는 내 값이 들어가므로 커밋하지 않는다.
6. 마지막에 `npm run doctor`가 `FAIL` 0건인지 확인한다. 아니면 설치가 끝난 것이 아니다.

## 시작 전: 저장소 받기 [에이전트]

이미 chute 저장소 폴더 안이면 건너뛴다. 빈 폴더에서 시작했다면 먼저 받는다.

```sh
git clone https://github.com/thumbsu/chute && cd chute
```

## 0. 준비 확인 [에이전트]

```sh
node --version   # v24.2 이상
npm --version
npm ci
```

확인: `node --version`이 24.2 이상이고 `npm ci`가 오류 없이 끝난다. 아니면 멈추고 사람에게 Node 설치를 요청한다.

[사람] Cloudflare 계정과 Cloudflare에 올려 둔 도메인이 있는지, chute를 올릴 주소(`<your-chute-domain>`)를 무엇으로 할지 사람에게 묻는다.

## 1. 설정 파일 만들기 [에이전트]

```sh
test -e wrangler.jsonc && echo '이미 wrangler.jsonc가 있음: 덮어쓰지 않는다' || cp wrangler.example.jsonc wrangler.jsonc
```

`wrangler.jsonc`가 이미 있으면 덮어쓰지 않는다(다시 실행해도 기존 설정이 사라지면 안 된다). 이 단계를 건너뛰고 사람에게 알린 뒤 기존 파일의 `<your-...>` 자리만 확인한다. 기존 파일에 `"assets"` 줄이 없으면(예시 화면이 생기기 전에 설치한 경우) `wrangler.example.jsonc`의 `"assets": { "directory": "./public" }` 줄을 같은 위치에 더한다. 새로 만들었다면 `wrangler.jsonc`의 `<your-chute-domain>`을 사람이 정한 주소로 바꾼다. `<your-d1-database-id>`는 2단계에서 채워진다. `"assets": { "directory": "./public" }` 줄은 그대로 둔다(예시 화면 `/app/`용).

확인: `grep -n '<your-' wrangler.jsonc | grep -v '^[0-9]*:[[:space:]]*//'`에 `<your-d1-database-id>` 말고는 남지 않는다(D1을 아직 만들지 않았으면 그 한 줄이 남고, 이미 만들었으면 아무것도 나오지 않는다). `grep -n '"assets"' wrangler.jsonc`가 한 줄을 낸다. 주석(`//`) 줄의 `<your-...>`는 예시 문구라 세지 않는다(`npm run doctor`의 `config.placeholder` 줄과 같은 기준).

## 2. D1 만들기와 마이그레이션

[사람] 로그인되어 있지 않으면 사람에게 `npx wrangler login`을 직접 실행해 달라고 요청하고 끝나면 알려 달라고 한다.

[에이전트] 먼저 이미 만든 D1이 있는지 본다.

```sh
npx wrangler whoami
grep -n '"database_id"' wrangler.jsonc | grep -v '<your-' | grep -v '^[0-9]*:[[:space:]]*//'
```

- 줄이 나오면(자리표시가 아닌 `database_id`가 이미 있다): `d1 create`를 실행하지 않는다. `--update-config`가 기존 `DB` 바인딩의 `database_name`과 `database_id`를 새 빈 DB로 바꿔 쓰기 때문이다. 기존 DB를 쓴다고 사람에게 알리고 아래 "빠진 마이그레이션만 적용"으로 간다.
- 아무것도 안 나오면(새 설치): 아래를 실행한다.

```sh
npx wrangler d1 create chute-db --binding DB --update-config
```

`wrangler.jsonc`의 `DB` 바인딩에 `database_id`가 채워졌는지 본다. `<your-d1-database-id>`가 남아 있으면 출력된 id로 바꾼다. 그 뒤 모든 마이그레이션을 이름순으로 적용한다.

```sh
(set -e; for f in migrations/*.sql; do npx wrangler d1 execute chute-db --remote --yes --file "$f" || { echo "failed: $f" >&2; exit 1; }; done)
```

**빠진 마이그레이션만 적용(기존 DB)**: 위 반복문을 그대로 돌리지 않는다. 이 저장소는 `wrangler d1 migrations apply`를 쓰지 않아 적용 기록 표(`d1_migrations`)가 없으므로, 파일을 다시 돌리면 이미 있는 표와 충돌한다(`wrangler d1 migrations apply`도 기록이 없어 0001부터 다시 적용하려 한다). 대신 `npm run doctor`의 `migrations.remote` 줄을 본다. `ok`면 적용할 것이 없다. `FAIL`이면 `->` 안내가 적은 빠진 파일만 이름순으로 적용하고 doctor를 다시 돌려 `ok`인지 본다. `skip`(원격 스키마를 읽지 못함)이나 `warn`(어느 단계와도 맞지 않음)이면 4단계로 가지 않고 멈춰 사람에게 그 줄을 보여 준다. 스키마를 확인하지 못한 채 새 코드를 배포하면 없는 칸을 읽다 실패할 수 있다(빠진 파일 적용은 `npx wrangler d1 execute DB --remote --yes --file migrations/<빠진 파일>`. `DB`는 `wrangler.jsonc`의 바인딩 이름이라 기존 설치의 `database_name`이 달라도 같은 DB를 가리키고, `doctor`가 `->`로 출력하는 명령과 같은 대상이다). 기존 DB는 `migrations.remote`가 `ok`일 때만 4단계로 간다.

확인: `failed:` 줄이 없고 `grep -n '<your-' wrangler.jsonc | grep -v '^[0-9]*:[[:space:]]*//'`가 아무것도 내지 않는다(주석 줄은 세지 않는다). 실패하면 파일 이름을 사람에게 보여 주고 멈춘다(DB를 지우고 다시 만들지 않는다).

## 3. Cloudflare Access [사람]

멈추고 사람에게 아래를 Cloudflare Zero Trust 대시보드에서 하게 한다. 에이전트는 대신 하지 않는다.

- 자체 호스팅(self-hosted) 애플리케이션을 하나 만든다. 보호할 경로(주소는 `<your-chute-domain>`): `/api/human/*`, `/api/admin/*`, `/oauth/authorize`, `/app/*`
- 정책 둘: 내 이메일을 허용하는 정책, 서비스 토큰을 허용하는 Service Auth 정책
- 서비스 토큰 하나를 만들어 Client ID와 Client Secret을 사람이 직접 보관한다(채팅에 붙여 넣지 않는다).
- 아래 경로는 Access 애플리케이션에 넣지 않는다: `/mcp`, `/api/agent/*`, `/g/*`, `/guide/*`, `/api/app/*`, `/oauth/register`, `/oauth/token`, `/.well-known/*`, `/webhooks/slack`. 특히 `/app/*`(화면, Access 뒤)와 `/api/app/*`(앱 토큰, Access 밖)를 헷갈리지 않는다.
- 팀 도메인(`<team>.cloudflareaccess.com`)과 애플리케이션의 AUD 태그는 5단계에서 쓰니 사람이 적어 둔다. 이 둘은 비밀번호가 아니라 설정 값이지만 채팅 대신 5단계의 입력 창에 직접 넣게 한다.

사람이 끝났다고 알리면 다음으로 간다.

## 4. 첫 배포 [에이전트]

```sh
npm run typecheck
npm test
npx wrangler deploy
```

확인: 세 명령이 모두 성공하고 `deploy`가 `<your-chute-domain>`을 보여 준다. 비밀값은 반드시 배포 뒤에 넣는다(배포 전에 넣으면 값이 들어가지 않은 채 끝날 수 있다).

## 5. 비밀값 [사람]

멈추고 사람에게 자기 터미널에서 아래를 하나씩 실행하고 값을 직접 입력하게 한다. 값은 채팅으로 받지 않는다. 사람의 터미널은 저장소 폴더가 아닐 수 있으므로 에이전트가 저장소의 절대경로를 알려 준다.

```sh
cd <저장소 경로>
npx wrangler secret put ACCESS_TEAM_DOMAIN
npx wrangler secret put ACCESS_AUD
npx wrangler secret put ALLOWED_HUMAN_EMAIL
npx wrangler secret put ACCESS_SERVICE_TOKEN_ID
```

- `ALLOWED_HUMAN_EMAIL`은 예시 화면(`/app/`)에 로그인하려면 필요하다.
- 웹훅(`mcp_events`) 리더를 쓸 때만 `SUBSCRIPTION_ENC_KEY`(`openssl rand -base64 32`로 만든 값)도 넣는다.

[에이전트] 사람이 끝났다고 하면 이름만 확인한다(값은 나오지 않는다).

```sh
npx wrangler secret list
```

확인: 위 이름들이 목록에 있다.

## 6. 첫 리더 등록 [사람]

이 단계의 명령(`add`, `eligible`, `leader`, `agents`)은 서비스 토큰(`CF_ACCESS_CLIENT_*`)이 필요하다. 비밀값을 에이전트의 셸로 넘기지 않으려고 전부 사람이 자기 터미널에서 실행한다. 에이전트는 멈추고 아래를 안내한 뒤, 사람이 보여 주는 `agents` 결과만 확인한다.

사람이 자기 터미널에서 저장소 폴더로 이동하고 환경 변수를 정한다. Secret은 채팅에 쓰지 않고 셸 환경이나 `op run` 같은 방식으로 넣는다.

```sh
cd <저장소 경로>
export CHUTE_URL=https://<your-chute-domain>
export CF_ACCESS_CLIENT_ID=<서비스 토큰 Client ID>
export CF_ACCESS_CLIENT_SECRET=<서비스 토큰 Client Secret>
```

에이전트 id 규칙(`<leader-id>`, `<worker-id>` 자리): 영문 알파벳, 숫자, `_`, `-`만 1~64자(한글, 공백, `@`는 안 된다). `human`, `system`, `leader`는 예약어라 쓸 수 없고, 다른 켜진 에이전트의 표시 이름과 같아도 안 된다. 예: 리더 `anokong`, 워커 `hachi`. 이름은 나중에 바꿀 수 있지만 id는 못 바꾼다.

먼저 이미 등록된 에이전트를 본다. 다시 설치하는 경우 쓰려던 id가 이미 있고 켜져 있으면(`enabled`가 1) 그 id의 `add`는 건너뛴다. 꺼진(`enabled` 0) id는 다시 켤 수 없으니 새 id로 `add`한다(같은 id로 `add`를 하면 `{"error":"already_exists"}`가 나오고 토큰은 나오지 않는다).

```sh
node src/cli/chute.ts agents
```

`add`의 응답에는 토큰이 한 번 나오므로 바로 비밀 저장소에 넣는다. 에이전트는 그 출력을 읽지 않는다. 리더는 `eligible`로 후보 표시를 한 뒤 `leader`로 올린다.

```sh
node src/cli/chute.ts add <leader-id> mcp_pull
node src/cli/chute.ts add <worker-id> rest
node src/cli/chute.ts eligible <leader-id> 1
node src/cli/chute.ts leader <leader-id>
node src/cli/chute.ts agents
```

[에이전트] 사람이 보여 준 `agents` 결과(토큰은 들어 있지 않다)에 쓸 리더와 워커가 켜진 상태(`enabled` 1)로 보이고 리더가 `leader` 역할인지만 확인한다. 토큰을 잃어버렸으면 사람이 `node src/cli/chute.ts token <id>`로 다시 발급한다(기존 토큰은 폐기된다).

## 7. 선택 기능 [사람]

Slack과 메일 깨우기는 필요할 때만 한다. 앱 만들기, 비밀값 입력, Email Routing 인증은 사람이 한다. 순서는 [SETUP.md](SETUP.md)의 7단계를 따른다. 요청받지 않았으면 건너뛴다고 알린다.

## 8. 설치 확인 [에이전트]

```sh
curl -i https://<your-chute-domain>/.well-known/oauth-protected-resource
npm run doctor
```

확인:

- `curl`은 200과 JSON, 응답 헤더 `Chute-Contract`를 낸다.
- `npm run doctor`는 읽기 전용이다. 줄마다 `[ ok ]`, `[warn]`, `[FAIL]`, `[skip]`이 나오고 마지막에 `요약: ok N, warn N, fail N, skip N`이 나온다. `fail`이 0이어야 한다. `FAIL` 줄 아래의 `->` 안내를 따라 고치고 다시 실행한다.
- `wrangler login`이 안 되어 있으면 원격 점검이 `skip`된다. 사람에게 로그인을 요청하고 다시 실행한다.
- 서비스 토큰 점검(`cli.auth`)은 `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`이 있는 셸에서만 돈다. 이 값은 에이전트에게 넘기지 않으므로 에이전트 셸에서는 그 점검만 `skip`이 정상이다. 사람이 6단계의 자기 터미널에서 `npm run doctor`를 한 번 더 실행해 `cli.auth`가 `ok`인지 보면 된다.

[사람] 마지막으로 브라우저에서 `https://<your-chute-domain>/app/`을 열어 Access 로그인 뒤 화면이 뜨는지 본다.

## 끝내기 전에

사람에게 다음을 요약해 알린다: 설치한 주소, `npm run doctor`의 요약 줄, 사람이 해야 남은 일(선택 기능, 토큰 보관). 비밀값과 토큰은 요약에 넣지 않는다.
