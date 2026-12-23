# 적합성 고정 파일

`contract/fixtures/*.json`은 서버 계약 시험(`tests/contract.test.ts`)이 실제 서버 응답으로 만든 시나리오 기록이다. 손으로 쓰지 않는다. 클라이언트는 이 파일로 자기 상태 매핑과 `since` 처리를 돌려 통과해야 붙인다. 계약 본문은 [docs/client-contract.md](../docs/client-contract.md)다.

## 서버 쪽

- 기본 `npx --no-install vitest run --maxWorkers=2`는 서버가 지금 만든 기록을 커밋된 파일과 비교하고, 다르면 실패한다.
- 의도한 변경이면 `UPDATE_CONTRACT=1 npx --no-install vitest run --maxWorkers=2 tests/contract.test.ts`로 다시 쓴다. 바뀐 diff를 검토한 뒤 커밋한다. 클라이언트가 영향받으면 계약 버전(`src/core/contract.ts`)을 올리는지 정한다.

## 파일 형식

```json
{
  "scenario": "state-transitions",
  "contract_version": 1,
  "description": "...",
  "steps": [ ... ]
}
```

단계는 두 종류다.

요청 단계:

```json
{
  "label": "dot이 claim한다",
  "as": "worker",
  "request": { "method": "POST", "path": "/api/agent/claim", "body": { "id": "<id:1>" } },
  "response": { "status": 200, "headers": { "chute-contract": "1" }, "body": { "ok": true, "id": "<id:1>", "status": "claimed" } },
  "after": {
    "ticket": "<id:1>", "card_state": "in_progress", "ack": "claimed",
    "view": {
      "agent": { "id": "<id:1>", "card_state": "in_progress", "ack": "claimed", "status": "claimed", "...": "get_ticket 바디 전체" },
      "app": { "id": "<id:1>", "card_state": "in_progress", "ack": "claimed", "status": "claimed", "...": "GET /api/app/work의 그 카드 항목" }
    }
  }
}
```

사건 단계(클라이언트가 요청하지 않은 서버 쪽 변화):

```json
{ "label": "lease_expired", "event": "lease_expired", "after": { "ticket": "<id:2>", "card_state": "queued", "ack": "claimed", "view": { "agent": { "...": "..." }, "app": { "...": "..." } } } }
```

- `as`: 요청한 주체. `leader`, `worker`(리더가 아닌 에이전트), `pickle`(다른 워커), `app`(앱 토큰), `human`(Access), `none`(토큰 없음. GET 전용 요청도 `none`으로 기록된다).
- `response.body`: JSON이면 객체, 텍스트 응답이면 문자열이다.
- `after.ticket`, `after.card_state`, `after.ack`: 그 단계 뒤에 서버가 그 카드에 대해 정한 값이다(`get_ticket`과 `/api/app/work`가 같다는 것도 서버 시험이 확인한다). 없는 단계도 있다.
- `after.view`: 그 단계 뒤 그 카드의 실제 표시 응답이다. 서버가 실제로 돌려준 것을 정규화한 것이고 손으로 쓰지 않는다. 클라이언트의 입력이다.
  - `view.agent`: 에이전트 표면 `GET /api/agent/tickets/<id>`(`get_ticket`)의 바디 전체.
  - `view.app`: 앱 표면 `GET /api/app/work`에서 그 카드의 항목. 앱 화면은 이것을 쓴다. 필드 설명은 `docs/client-contract.md`의 읽기 응답 절이다. 한 줄 예(`ack.json`의 첫 `view.app`): `{"id":"<id:1>","status":"open","waiting_question_id":null,"card_state":"queued","ack":"sent","result":null, ...}`.
- `after.cursor`, `after.list`: since 시나리오에서 그 단계 뒤 클라이언트가 가져야 할 커서 값과 일 목록(`{tickets: [id...], results: [id...]}`)이다. 응답에 `seq`가 있으면 커서는 그 값이고, 없으면(일시정지 응답) 직전 값이다. 목록은 `seq`가 있고 `changed:false`가 아닌 응답에서 응답의 것으로 바뀌고, 그 밖에는 직전 값이다. 일시정지 단계에서 목록이 그대로임을 보인다. 처음은 커서 `0`, 빈 목록이다.
- 사건 이름: `lease_expired`(임대 만료로 서버가 카드를 되돌림), `pause`, `resume`(관리자 일시정지와 재개).

## 정규화 규칙

- UUID는 파일 안에서 처음 나온 순서대로 `<id:1>`, `<id:2>`다. 같은 id는 같은 자리표시자다. 요청 경로와 바디 안의 id도 같다.
- 이름이 `_at`, `_until`로 끝나는 숫자 칸은 `<time>`이다. `null`은 그대로 둔다.
- `seq`와 `since`는 자리표시자 없이 실제 숫자다. 시나리오마다 새 DB에서 시작하므로 값이 결정적이다. 클라이언트는 숫자를 그대로 저장하고 보낸다. 숫자의 크기에 뜻을 두지 않는다. 같은지 다른지만 본다.
- 토큰은 `<token>`이다. 요청 헤더는 기록하지 않는다.
- 그 밖의 값(`status`, `card_state`, 제목, 키, 오류 코드, 개수)은 그대로다.

## 시나리오

| 파일 | 보여 주는 것 |
| --- | --- |
| `state-transitions.json` | 정상 전이, 임대 만료로 `in_progress`에서 `queued`, 질문과 답, 이미 답한 질문에 다시 답하면 409, 실패, 잘못된 전이(409, 403, 404) |
| `ack.json` | `sent`에서 `delivered_to_leader`까지, 사람 티켓은 `replied`에서 멈춤, 종료 결과 없는 취소 |
| `since.json` | `since=0`, `changed:false`, 남의 일로 `seq`만 변함, 일시정지에서 목록·커서 보존과 앱 쓰기 423, 잘못된 `since` |
| `duplicates.json` | 같은 키, 같은 근거와 담당의 다른 키 `{id, duplicate:true}`, 닫힌 뒤 재전송 |
| `approval.json` | `needs_approval`, `decision` 승인·거절 기록, 두 질문 각각의 스레드 상세 |
| `mentions.json` | 맨 앞 `@이름`, 중복 애칭 400, 모르는 이름은 거절하지 않음 |
| `contract-version.json` | 응답 헤더 `Chute-Contract`, MCP `initialize`의 `_meta`(`serverVersion`은 시험 환경의 `dev`) |

## 클라이언트 통과 기준

모든 파일의 모든 단계에서 다음이 맞으면 통과다.

1. **상태 매핑**: `after.view`(쓰는 표면의 것: `view.agent` 또는 `view.app`)를 클라이언트의 화면 상태 매핑에 넣었을 때 결과가 `after.card_state`와 `after.ack`와 같다. 서버 값을 그대로 보여 주는 것이 정답이다. 클라이언트가 서버의 전이 규칙을 다시 구현하지 않아도 통과해야 한다. 클라이언트가 보여 주는 라벨은 달라도 되고, 서버 값에서 라벨로 가는 매핑이 하나로 정해지면 된다.
2. **since 처리**: since 시나리오의 응답을 파일 순서대로 넣었을 때 클라이언트가 가진 커서와 목록이 각 단계의 `after.cursor`, `after.list`와 같다. 일시정지의 seq 없는 `{work:0}`에서 목록을 비우지 않는다. `changed:false`와 `seq`만 있는 `{work:0, seq}`를 오류로 다루지 않는다.
3. **오류와 일시정지**: `response.status`가 4xx인 단계에서 클라이언트가 상태를 바꾸지 않고 오류로 보이며, 409면 자동 재전송하지 않고 다시 읽는다. 일시정지 단계의 `{work:0}`을 오류로 다루지 않고, 목록과 커서를 바꾸지 않는다.
4. **모르는 값**: 모르는 `card_state`나 모르는 필드가 와도 죽지 않는다.
5. **버전**: 시험한 `contract_version`이 서버의 `Chute-Contract` 헤더와 같다.
6. **승인·거절 표시**: 승인 답변 뒤 스레드 상세(`GET /api/app/threads/<thread_id>`) 응답의 `messages[].decision`으로 판정한다. `approval.json`의 "스레드 상세" 단계가 그 응답이다(승인 질문은 `approved`, 거절 질문은 `rejected`를 각각 기록한 단계가 있다). 질문 행은 `null`이다. `get_ticket`의 답 목록으로 판정하지 않아도 된다(값은 같다).

서버가 계약을 바꾸면 고정 파일이 바뀐다. 파일이 바뀌면 클라이언트 시험을 다시 돌린다.
