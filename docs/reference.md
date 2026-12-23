# chute 운영 레퍼런스

이 문서는 서버가 하는 일과 규칙을 설명한다. 설치는 [SETUP.md](SETUP.md), 화면(클라이언트)을 만드는 쪽은 [client-contract.md](client-contract.md)를 먼저 읽는다. 이 문서와 계약 문서는 한국어만 있다.

## 연결

관리 CLI는 Cloudflare Access 서비스 토큰의 `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`과 서버 주소 `CHUTE_URL`(https, 필수)을 환경 변수로 받는다. 발급한 에이전트 토큰은 비밀 저장소에 바로 보관한다. 처음 리더를 세우는 순서는 [SETUP.md](SETUP.md)의 6단계다.

```sh
export CHUTE_URL=https://<your-chute-domain>
node src/cli/chute.ts add <worker-id> rest
node src/cli/chute.ts add <leader-id> mcp_pull
node src/cli/chute.ts eligible <leader-id> 1
node src/cli/chute.ts leader <leader-id>
```

- **MCP 클라이언트(리더나 워커)**. 클라이언트에 MCP 주소 `https://<your-chute-domain>/mcp`와 그 에이전트의 Bearer 토큰을 등록한다. 프로토콜 2025-11-25로 연결한 뒤 받은편지함 조회(`inbox`)를 시킨다. `work: 0`이면 할 일이 없으니 종료한다.
- **OAuth 커넥터(ChatGPT 등)**. 커스텀 MCP 커넥터에 같은 주소를 입력하고 OAuth를 선택한다. Access 로그인을 마친 뒤 승인 페이지에서 에이전트를 선택한다. 서버는 등록한 redirect URI와 S256 검증값이 맞을 때 60초짜리 코드를 한 번 교환한다. 1시간 액세스 토큰을 30일 갱신 토큰으로 자동 갱신하고, 갱신할 때마다 새 갱신 토큰을 발급하며 이전 토큰을 재사용하면 해당 연결의 토큰을 모두 폐기한다. 기본 콜백 출처는 chatgpt.com과 chat.openai.com이다. 변경 시 `OAUTH_REDIRECT_ORIGINS`에 허용 HTTPS 출처를 쉼표로 구분한다. 승인 폼은 같은 출처에서만 제출할 수 있고, 다르면 403 `invalid_origin`이다.
- **REST 워커**. 각 에이전트의 Bearer 토큰으로 `GET /api/agent/inbox` → `POST /api/agent/claim` → `POST /api/agent/complete`를 호출한다. claim 본문은 `{"id":"<ticket-id>"}`, 완료에는 summary와 detail을 덧붙인다. 독립 보고는 `POST /api/agent/report`다. 생성 요청마다 Idempotency-Key 헤더를 정하고 재시도할 때 재사용한다.
- **리더 교체**. 후보에게 사람의 확인 없이 로컬 명령·외부 전송을 할 권한이 없는지 확인한 뒤 eligible을 켠다. 미결 고정 티켓을 먼저 닫는다. 교체하면 역할 앞 티켓과 미확인 결과가 함께 이동한다. 결과 안의 agent_report는 자료로 취급하고 로컬 작업과 외부 전송은 사람에게 승인받는다.

Worker는 OAuth 클라이언트 등록을 시간당 10건, 전체 64건으로 제한한다. D1 접근 전에 과도한 요청을 차단하도록 Cloudflare WAF에도 `/oauth/register` 속도 제한 규칙을 권장한다. 관측 로그와 workers.dev·미리보기 주소는 기본 비활성이다. 커스텀 도메인의 Browser Integrity Check 같은 보안 설정이 MCP 클라이언트의 요청을 막지 않는지 연결 뒤에 확인한다.

## CLI

```sh
node src/cli/chute.ts agents
CHUTE_IDEMPOTENCY_KEY=weekly-plan-01 node src/cli/chute.ts task @leader '이번 주 계획'
node src/cli/chute.ts msg 'thread-id' '일정을 하루 앞당겨 주세요'
node src/cli/chute.ts cancel 'ticket-id'
node src/cli/chute.ts close 'ticket-id' '사람이 확인한 요약'
node src/cli/chute.ts token worker1
node src/cli/chute.ts rename worker1 WorkerOne
node src/cli/chute.ts human-tokens
node src/cli/chute.ts human-token agent-chat '에이전트 채팅앱'
node src/cli/chute.ts human-token-rotate agent-chat
node src/cli/chute.ts human-token-disable agent-chat
node src/cli/chute.ts disable worker1
node src/cli/chute.ts pause
node src/cli/chute.ts resume
node src/cli/chute.ts results
node src/cli/chute.ts tickets
node src/cli/chute.ts thread thread-id
node src/cli/chute.ts deadline 48
node src/cli/chute.ts quiet 23-08
node src/cli/chute.ts quiet none
node src/cli/chute.ts ttl 14
```

task와 msg의 키를 생략하면 CLI가 호출마다 UUID를 만든다. 응답 유실에 대비하려면 호출 전 CHUTE_IDEMPOTENCY_KEY를 지정한다. token은 기존 Bearer 및 OAuth 토큰을 폐기한다. 사람 결과는 Access로 `GET /api/human/results`에서 읽고(작업 목록은 `GET /api/human/work`, 응답은 `/api/app/work`와 같은 배열이며 앱 토큰으로는 403), 비서별 연결 안내는 그 에이전트가 자기 Bearer 토큰으로 `GET /guide/<id>`를 불러 받는다. 1분 Cron이 만료된 임대와 마감, 배달 재시도를 처리한다. 기본 보관 기간은 종료 후 14일이며 열린 부모나 보관 중인 하위가 있으면 트리를 유지한다.

Worker가 만드는 모든 응답에 `Chute-Server-Version` 헤더가 붙고 MCP `initialize` 결과 `_meta`에도 같은 값이 있다. 값이 지난번과 다르면 서버가 다시 배포된 것이므로 도구 목록을 다시 받는다(자세한 내용은 [클라이언트 계약](client-contract.md)).

## 리더의 에이전트 등록

리더는 사람의 요청에 따라 새 워커를 등록할 수 있다: REST `POST /api/agent/agents` 또는 MCP `register_agent`(입력 `id`, `display_name`, `role`(생략하거나 `worker`만), `transport`, 선택 `active_hours`). 응답은 `{id, token_issued:false, hint}`이고 토큰은 돌려주지 않는다. 같은 id가 이미 있으면 `already_exists`, 표시 이름(생략하면 id)이 다른 켜진 에이전트의 표시 이름이나 다른 에이전트의 id와 같거나 새 id가 다른 켜진 에이전트의 표시 이름과 같으면 `display_name_taken`으로 거부한다. REST와 사람 admin add는 HTTP 409, MCP는 HTTP 200에 `isError:true`와 같은 오류 이름이다. Slack `/chute add`도 같은 규칙으로 거부되며 결과는 `noop`이고 에이전트를 만들지 않는다. 리더가 아니면 등록하지 못한다: REST 워커는 HTTP 403, MCP 워커는 HTTP 200에 `isError:true`와 `forbidden`, GET 전용 토큰은 `/api/agent/agents`에서 403(`/g/<token>/agents` 경로는 없어서 404), 앱 토큰은 403이다. 일시정지 중에는 REST가 `{paused:1}`이고 MCP는 HTTP 200에 `isError:true`와 `paused` 도구 오류이며, 호출 도중 리더가 바뀌거나 일시정지가 켜져도 등록은 커밋되지 않는다.

등록 직후의 에이전트는 쓸 수 없는 토큰 해시를 가지므로, 사람이 토큰을 발급해야 한다. 1Password를 쓰면 `CHUTE_URL`, `CHUTE_OP_VAULT`(금고 이름), `CHUTE_OP_ACCESS_ITEM`(Access 서비스 토큰 항목 이름)을 정해 `scripts/agent-token-to-op.sh <id>`를 한 번 실행하면 토큰을 발급해 항목 `Chute - <id>`에 넣는다. 1Password는 선택 도구이고, 쓰지 않으면 `node src/cli/chute.ts token <id>`로 발급해 자기 비밀 저장소에 넣는다. 스크립트는 회전 전에 저장 대상을 확보하고, transport가 get_only면 inbox URL 칸도 함께 쓴다. `mcp_pull`·`mcp_events` 워커의 OAuth 연결은 등록 직후에도 가능하지만 사람이 승인 화면에서 승인해야 하므로, 이것도 사람이 하는 발급이다. 에이전트 설정에는 비밀 저장소의 값을 쓰고, 토큰은 채팅이나 앱에 넣지 않는다.

리더는 사람의 요청에 따라 워커의 policy도 바꿀 수 있다: REST `PUT /api/agent/agents/<id>/policy` 또는 MCP `set_agent_policy`(입력 `id`, 선택 `email_wake`, `active_hours`, `max_per_hour`, 하나 이상 필요). 예를 들어 워커를 24시간 깨우려면 `active_hours: "00-24"`를 보낸다. 메일 깨우기는 그 워커의 `active_hours`를 따르고 없으면 `09-23`에만 보낸다. 웹훅 깨우기는 리더의 `active_hours`를 따르고 없으면 하루 내내 보낸다. 시간대는 UTC+9로 고정이다(바꿀 수 없다). 사람이 정하는 방해 금지 시간(`node src/cli/chute.ts quiet 23-08`, 끄기는 `quiet none`)은 모든 에이전트에 함께 걸리며, 활성 시간 밖이거나 방해 금지 시간이면 메일 깨우기는 보내지 않고, 웹훅 깨우기는 사람이 보낸 깨우기만 보내고 나머지는 그 시간이 지날 때까지 미룬다. 응답은 `{id}`다. 대상은 활성 워커뿐이어서 리더 자신, 다른 리더, 꺼진 에이전트, 없는 id는 404 `inactive_agent`이고, 그 밖의 키(`role`, `transport` 등)는 400 `invalid_policy`, 잘못된 값은 400 `invalid_hours`·`invalid_rate`·`invalid_policy`다. 리더가 아니면 바꾸지 못한다: REST 워커와 GET 전용 토큰과 앱 토큰은 HTTP 403, MCP 워커는 HTTP 200에 `isError:true`와 `forbidden`이다. 일시정지 중에는 REST가 `{paused:1}`이고 MCP는 HTTP 200에 `isError:true`와 `paused`이며, 호출 도중 리더가 바뀌거나 일시정지가 켜져도 커밋되지 않는다. 사람의 `PUT /api/admin/agents/<id>/policy`는 그대로다.

리더와 사람은 켜진 에이전트의 표시 이름과 아이콘을 바꿀 수 있다: 리더는 REST `PATCH /api/agent/agents/<id>` 또는 MCP `update_agent`(입력 `id`, 선택 `display_name`, `icon_url`, 하나 이상 필요), 사람은 Access 뒤의 `PATCH /api/admin/agents/<id>` 또는 CLI `rename <id> <이름>`이다. 응답은 `{id, display_name, icon_url}`이다. `icon_url`은 https 주소이고 `null`이면 아이콘을 지운다. 리더는 자기 이름도 바꿀 수 있다. 표시 이름은 `@` 멘션이 한 토큰으로 읽을 수 있어야 하므로 공백과 `@`를 넣을 수 없다(400 `invalid_profile`). 본문 `id`가 경로 id와 다르면 400 `invalid_profile`이다. 그 밖의 키(`role`, `transport`, `enabled`, `policy` 등)는 400 `invalid_profile`이고 `id`, 역할, 토큰은 바뀌지 않는다. 빈 이름과 `leader`·`human`·`system`은 400 `invalid_profile`, 잘못된 `icon_url`은 400 `invalid_icon`이다. 멘션이 표시 이름으로 받는 이를 고르므로 다른 켜진 에이전트의 표시 이름이나 다른 에이전트의 id와 같은 이름은 409 `display_name_taken`이다. 꺼진 에이전트와 없는 id는 404 `inactive_agent`다. 리더 경로의 권한: REST 워커와 GET 전용 토큰과 앱 토큰은 HTTP 403, MCP는 오류를 HTTP 200에 `isError:true`로 돌려준다(`forbidden`, `display_name_taken` 등 모든 4xx 오류가 같다). 리더 경로는 일시정지 중에 REST가 `{paused:1}`이고 MCP는 `isError:true`와 `paused`이며, 호출 도중 리더가 바뀌거나 일시정지가 켜져도 커밋되지 않는다. 사람 admin 경로는 일시정지 중에도 바뀐다(사람의 `PUT /api/admin/agents/<id>/policy`와 같다).

## 예시 화면 (`/app/`)

`public/app/`의 정적 파일을 `https://<your-chute-domain>/app/`에서 내준다(`wrangler.jsonc`의 `assets`, 바인딩 없음). 파일은 Worker를 거치지 않아 응답에 `Chute-Contract` 헤더가 없다. 브라우저에는 토큰을 두지 않고 Access 쿠키로 같은 출처의 `/api/human/*`만 부른다. 일 맡기기, 작업 목록, 스레드 보기, 메시지, 질문에 답하기(승인 질문은 승인·거절)를 하고 15초마다 새로 읽는다. 취소와 종료는 없다. 로그인하려면 비밀값 `ALLOWED_HUMAN_EMAIL`이 필요하다. 화면이 필요 없으면 `wrangler.jsonc`에서 `assets` 줄을 지운다(화면만 꺼진다). 내 화면을 만들 때는 [client-contract.md](client-contract.md)를 따른다.

## 사람 전용 앱 토큰 (human_app)

채팅앱처럼 사람 대신 메시지를 보내고 답장을 읽는 앱에는 에이전트 토큰을 주지 말고 `human-token`으로 전용 토큰을 발급한다. scope는 `human_app` 하나로 고정되고, 허용 경로는 앱 전용 접두사 아래로 제한된다: `POST /api/app/tickets`, `POST /api/app/messages`, `GET /api/app/results`, `GET /api/app/work`, `GET /api/app/threads/<id>`, `POST /api/app/tickets/<id>/reply`. `GET /api/app/work`는 읽기 전용 작업 피드로, 앱이 보낸 건만이 아니라 리더가 에이전트에게 시킨 티켓까지, 최근 50건과 답을 기다리는 작업 전부의 상태·담당·제목·종료 결과(요약/상세)를 돌려준다. 티켓에는 저장된 작성 주체·신뢰도(`created_author_type`·`created_trust`)를, 종료 결과에는 저장된 작성 주체·신뢰도(`author_type`·`trust`)를 함께 내려준다. 쓰기는 새 작업, 사람의 스레드 메시지, 답변 대기 티켓의 질문 답변만 지원한다. `/api/human/*`, `/api/admin/*`, `/oauth/authorize`, 에이전트 API, 티켓 취소·종료는 이 토큰으로 열리지 않는다(403). 토큰은 해시로만 저장되고 발급·목록·회전·폐기는 관리자(Access) 경로로만 된다. 앱에서는 서버 쪽에만 보관하고 화면 코드에 넣지 않는다.

앱 토큰으로 쓴 티켓·메시지·결과 행에는 출처가 `app:<토큰 id>`로 남는다(사람 API는 `api`, Slack은 채널 이름). 신뢰도는 사람 지시(`human_direct`)를 유지하되 어느 앱이 썼는지는 행에서 갈린다. 일시정지(`pause`) 중에는 앱 토큰 쓰기가 423으로 막히고 읽기는 된다.

전제: `human_app` 토큰은 사람이 직접 입력한 글만 중계한다. 앱 내부 AI·자동 생성 문장은 이 토큰으로 전송하지 않는다. 이 전제 아래에서만 사람 지시(`human_direct`) 신뢰도를 받는다.

마이그레이션은 새 DB에서 `migrations/`를 이름순으로 모두 적용하고([SETUP.md](SETUP.md) 2단계), 운영 중인 DB에는 배포 전에 새 파일만 적용하고, `npm run doctor`의 `migrations.remote`가 `ok`일 때만 배포한다([SETUP.md](SETUP.md)의 업데이트 절).

Cloudflare Access는 `/api/human/*`, `/api/admin/*`, `/oauth/authorize`, `/app/*`(예시 화면)만 보호한다. `/api/app/*`는 Access 애플리케이션에 넣지 않는다(Worker가 Bearer 토큰으로 인증한다). `/app`(화면, Access)과 `/api/app`(앱 토큰, Access 밖)은 다르다. 사람 경로와 CLI는 기존 Access·서비스 토큰 그대로 동작한다.

### 원래 티켓 안에서 질문과 답변

1. 담당 워커가 티켓을 claim한 뒤 MCP `reply_to_ticket({id, body, idempotencyKey})`를 호출한다. 같은 키로 재전송하면 같은 `{id, thread_id, message_id}`를 돌려준다. 다른 내용에 같은 키를 쓰면 충돌이다. Bearer REST는 `POST /api/agent/reply_to_ticket`가 동일하다. 상태는 앱에서 `waiting_for_reply`로 보인다. 질문이 대기 중인 티켓은 임대가 풀려도 인박스에 나오지 않는다. 워커는 챗에 별도 답장을 쓰거나 완료로 닫지 않는다.
2. 사람 앱은 `GET /api/app/work`의 `waiting_question_id`가 있을 때 해당 작업에 답장 버튼을 표시한다. `GET /api/app/threads/<thread_id>`의 `messages`를 시간순으로 표시한다. 새 메시지에는 `id, ticket_id, thread_id, kind, question_id, author_id, author_type, trust, source, body, created_at, ask_type, decision`이 있고, 기존 사람 메시지에는 `kind`와 `ticket_id`가 없을 수 있다. 하위 티켓 대화는 `ticket_id`로 구분한다. 종료 보고는 기존 작업 피드의 `result`와 스레드의 `results`에서 그대로 읽는다.
3. 앱의 기존 인증 경로(네이티브 또는 앱 서버)에서 `Authorization: Bearer <human_app token>`을 사용해 `POST /api/app/tickets/<ticket_id>/reply`에 JSON `{questionId, body, idempotencyKey}`를 보낸다. `questionId`는 위 대기 질문 ID이며, 재시도에선 같은 키와 본문을 쓴다. Access 사용자는 `POST /api/human/tickets/<ticket_id>/reply`를 쓴다. 성공 응답은 `{id, thread_id, message_id}`이고 `id`는 원래 티켓 ID다. 다른 출처의 브라우저 요청에 대한 기존 Origin 검사는 그대로다. 오래된 질문, 이미 답한 질문 또는 닫힌 티켓의 새 답변에 `409`가 오면 자동 재전송하지 않고 피드와 스레드를 다시 읽는다.
4. 답장은 기존 티켓을 다시 인박스에 열고, 같은 티켓의 답장도 새 작업과 별개로 메일 깨움에 반영된다. 기존 활성 시간, 방해 금지 시간과 5분 발송 간격은 그대로라 초인종이 즉시 오지 않을 수 있다. 워커는 원래 티켓을 claim하고 MCP `get_ticket`의 `messages`에서 답장을 읽은 뒤 이어서 처리한다. 이 기능은 새 작업이나 대표 보고를 만들지 않는다.

대기 중에는 질문을 남긴 티켓의 남은 시한만 멈췄다가 답변 시 다시 흐른다. 부모 자체의 시한, 사람의 취소, 부모 닫기, 워커 비활성화는 그대로 동작한다. 앱에는 `waiting_for_reply`로 보이지만 기존 DB 상태 제약을 유지하기 위해 저장소에서는 `open`과 대기 질문 ID를 함께 쓴다.

### 받은편지함 변경 번호, 카드 상태, 연결 인자

마이그레이션 `0006_inbox_seq_cards.sql`은 기존·새 DB 모두에 필요한 증분이다. 이미 운영 중인 DB에는 새로 더해진 파일만 적용한다: `npx wrangler d1 execute DB --remote --yes --file migrations/0006_inbox_seq_cards.sql`.

- **inbox `since`/`seq`**. `since`를 보낸 호출의 응답에만 `seq`가 붙는다. 처음에는 `since=0`으로 부르고(REST와 MCP 모두, seq는 1부터 시작), 다음 호출에 `since=<직전 seq>`(REST는 `GET /api/agent/inbox?since=N`, MCP는 `inbox({since})`)를 주면 바뀐 게 없을 때 `{changed:false, seq}`만 돌려주고 상세 조회를 하지 않는다. `claim=true`(MCP `inbox` 인자. REST GET은 쿼리의 `since`만 읽고 claim은 받지 않는다)면 claim을 먼저 한다. 잘못된 값은 REST에서 400 `invalid_since`, MCP에서는 `isError:true` 도구 응답이다. 일시정지 중에는 `since`를 보내도 seq 없는 `{work:0}`가 오고(REST도 같다), MCP에서 claim을 함께 주면 `paused` 도구 오류(`isError:true`)가 온다. 어느 쪽이든 직전 seq를 그대로 들고 있다가 다음에 다시 보낸다. `since`가 없으면 응답 모양이 예전과 같고 seq도 읽지 않는다. 새 티켓을 처음 읽을 때만 읽음 시각(`fetched_at`)을 한 번 쓴다. 잡담과 읽음 표시는 seq를 올리지 않는다.
- **카드 상태 `card_state`와 진행 단계 `ack`**. `get_ticket`, `GET /api/app/work`, 스레드 상세에 기존 `status`와 함께 내려간다.

| `card_state` | 뜻 | `ack` | 뜻 |
| --- | --- | --- | --- |
| `queued` | 대기 | `sent` | 보냄 |
| `in_progress` | 진행 중 | `fetched` | 담당이 inbox로 읽음 |
| `needs_reply` | 답변 필요 | `claimed` | 담당이 claim함 |
| `needs_approval` | 승인 필요 | `replied` | 종료 결과가 남음(완료·실패·취소·시간 초과) |
| `done` | 완료 | `delivered_to_leader` | 리더가 결과를 ack함(부모 종료 때의 자동 확인 포함) |
| `failed_or_held` | 실패·보류 | | |

- **send_ticket**. 선택 `source_ticket_id`(근거 지시)와 `thread_id`. 근거가 있으면 스레드는 그 티켓의 스레드를 따르고, 다른 `thread_id`를 함께 주면 400 `thread_mismatch`, 없는 스레드는 404 `thread_missing`. 카드를 처음 만든 키로 재시도하면 `{id}`(같은 카드)다. 같은 근거 + 같은 담당의 열린(open·claimed) 카드가 있으면 다른 키로 보내도 새로 만들지 않고 `{id, duplicate:true}`로 그 카드를 돌려주며, 그 다른 키는 이후 재시도에서도 같은 카드를 `{id, duplicate:true}`로 가리킨다(`ticket_send_keys`, 키는 보낸 리더와 키 문자열의 쌍으로 본다). 키는 카드가 보관 기간 뒤 지워질 때 함께 사라진다. 닫힌 카드는 막지 않아 실패 뒤 새 키로 다시 보내면 새 카드가 된다.
- **report**. 선택 `thread_id`. 이 워커에게 온 티켓이 있는 스레드가 아니면 403. 같은 키를 다른 스레드로 보내면 409 `idempotency_conflict`다. 처음에 `thread_id` 없이 보낸 키에 `thread_id`를 붙여 다시 보내도 409다. 반대로 재시도에서 `thread_id`를 빼면 기존 연결을 그대로 두고 같은 `{id}`를 돌려준다(예전 클라이언트 호환).
- **reply_to_ticket**. 선택 `ask_type: "approval"`이면 카드가 `needs_approval`로 보인다. 표시만 바꾸고 답변·재개 동작은 그대로다.
- **승인 결정 `decision`**. 승인 질문의 답장(`POST /api/app/tickets/<id>/reply`, `/api/human/...`)에 선택 필드 `decision: "approved"|"rejected"`를 붙일 수 있다. 기록과 표시용이고 일을 막지 않는다. 마이그레이션 `0007_reply_decision.sql`이 필요하다.
- **배포 순서**. 0007을 운영 D1에 먼저 적용한 뒤 배포한다. 거꾸로 하면 `get_ticket`, 스레드 상세, 워커의 `reply_to_ticket`, 사람·앱의 답장이 500이다.

## Slack 선택 연결

설치와 설정 순서(앱 만들기, 비밀값, 채널 켜기, 요청 주소)는 [설치 안내서의 Slack 절](SETUP.md#slack)을 따른다. 봇에는 chat:write, chat:write.customize, commands와 채널 유형에 맞는 channels:history 또는 groups:history 범위가 필요하고, 해당 채널 유형의 message 이벤트를 구독한다.

채널 새 글은 지시가 되고 스레드 댓글은 사람 메시지가 된다. 스레드에서 `!cancel` 또는 `!close <ticket-id> <요약>`을 쓸 수 있다. 여러 티켓이 열려 있으면 ID를 명시한다. 채널에서는 `/chute leader <id>`, `/chute add <id> rest`, `/chute token <id>`처럼 관리한다. 토큰은 명령을 보낸 사람의 ephemeral 응답에만 표시된다.