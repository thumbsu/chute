#!/usr/bin/env bash
# 사람이 돌리는 스크립트다. 리더가 register_agent로 등록한 에이전트의 토큰을 발급해 1Password에 넣는다.
# 토큰은 화면과 인자와 임시 파일에 두지 않는다. 셸 변수, 환경 변수, 파이프(stdin)로만 다룬다.
#
# 1Password(op CLI와 jq)는 선택 도구다. 쓰지 않으면 `node src/cli/chute.ts token <id>`로 토큰을 발급해 다른 비밀 저장소에 넣는다.
#
# 사용: CHUTE_URL=https://<your-chute-domain> CHUTE_OP_VAULT=<금고 이름> CHUTE_OP_ACCESS_ITEM=<항목 이름> \
#       scripts/agent-token-to-op.sh <id>
#   CHUTE_URL: 필수. https여야 한다.
#   CHUTE_OP_VAULT: 필수. 토큰 항목 "Chute - <id>"를 둘 1Password 금고 이름.
#   CHUTE_OP_ACCESS_ITEM: 필수. Access 서비스 토큰을 담은 항목 이름(같은 금고).
#
# 원칙: 출력 항목은 입력 Access 항목과 다른 실제 항목이어야 한다. 이름이 아니라 항목 ID로 회전 전에 한 번만 판정한다.
#
# 순서: 회전하기 전에 저장 대상을 확보한 뒤 회전한다(회전은 기존 토큰을 즉시 무효로 만든다).
#   1) GET /api/admin/agents로 id의 transport를 읽는다. 없거나 꺼져 있으면 멈춘다.
#   2) 1Password 항목 "Chute - <id>"를 조회한다. 없으면 빈 credential로 만들고, 둘 이상이거나 조회가
#      실패하면(잠금, 권한, 네트워크) 멈춘다.
#   3) POST /api/admin/agents/<id>/token으로 회전하고 새 토큰을 항목에 쓴다.
#   transport가 get_only면 "get_only inbox URL" 칸도 함께 쓴다. 그 밖의 transport는 그 칸을 건드리지 않는다.
#
# 가정(실제로 확인하지 못했다. 다르면 아래 두 op read 경로나 칸 이름을 고친다):
#   Access 서비스 토큰의 client id가 Access 항목의 username 칸, secret이 credential 칸에 있다.
#   항목 ID를 구한 뒤 op://$CHUTE_OP_VAULT/<항목 ID>/username 과 .../credential 로 읽는다(secret reference는 이름 대신 고유 ID도 받는다).
#   이 값은 src/cli/chute.ts가 읽는 CF_ACCESS_CLIENT_ID와 CF_ACCESS_CLIENT_SECRET에 해당한다.
#
# op 2.34.0 help로 확인한 것:
#   - create는 `op item create -`로 JSON을 stdin에서 받고, edit는 `op item edit <title>`에 JSON을 파이프로
#     받는다. 파이프와 --template은 함께 쓸 수 없다.
#   - `op item get --format json`은 --reveal이 없으면 민감 칸(CONCEALED)을 가릴 수 있다("--reveal: Don't
#     conceal sensitive fields"). 그래서 edit 경로는 --reveal을 붙여 기존 숨김 칸의 값을 그대로 다시 쓴다.
#     (가려진 값을 그대로 다시 쓰면 기존 칸이 망가진다.)
set -euo pipefail
# 출력 형식은 명령마다 지정한다. 사용자의 OP_FORMAT 설정이 비교를 바꾸지 않게 한다.
unset OP_FORMAT

id="${1:?usage: $0 <id>}"
[[ "$id" =~ ^[A-Za-z0-9_-]{1,64}$ ]] || { echo "invalid id" >&2; exit 1; }

base="${CHUTE_URL:?CHUTE_URL required (예: https://chute.example.com)}"
[[ "$base" == https://* ]] || { echo "HTTPS required" >&2; exit 1; }
base="${base%/}"
vault="${CHUTE_OP_VAULT:?CHUTE_OP_VAULT required (1Password 금고 이름)}"
access_item="${CHUTE_OP_ACCESS_ITEM:?CHUTE_OP_ACCESS_ITEM required (Access 서비스 토큰 항목 이름)}"
title="Chute - $id"
# Access 항목은 이름이 아니라 실제 항목 ID로 읽는다. 아래에서 출력 항목 ID와 비교하는 기준이다.
access_id="$(op item get "$access_item" --vault "$vault" --format json | jq -er .id)"
cid="$(op read "op://$vault/$access_id/username")"
secret="$(op read "op://$vault/$access_id/credential")"
# 비밀이 인자에 남지 않도록 헤더는 stdin 설정(-K -)으로 넘긴다.
access_curl() {
  printf 'header = "CF-Access-Client-Id: %s"\nheader = "CF-Access-Client-Secret: %s"\n' "$cid" "$secret" |
    curl -fsS -K - "$@"
}

# 1) 대상 에이전트 확인 (회전 전)
agents="$(access_curl "$base/api/admin/agents")"
transport="$(printf '%s' "$agents" | jq -r --arg id "$id" '[.[] | select(.id == $id and .enabled == 1)][0].transport // empty')"
[ -n "$transport" ] || { echo "agent not found or disabled: $id" >&2; exit 1; }

# 2) 저장 대상 확보 (회전 전)
items="$(op item list --vault "$vault" --format json)"
matches="$(printf '%s' "$items" | jq -r --arg t "$title" '[.[] | select(.title == $t)] | length')"
case "$matches" in
  0)
    jq -n --arg t "$title" --arg i "$id" '{title: $t, category: "API_CREDENTIAL", fields: [
        {id: "username", label: "username", type: "STRING", value: $i},
        {id: "credential", label: "credential", type: "CONCEALED", value: ""}]}' |
      op item create --vault "$vault" - >/dev/null
    ;;
  1) ;;
  *) echo "multiple 1Password items titled '$title'; resolve by hand" >&2; exit 1 ;;
esac
# 항목 ID와 상세(숨김 칸 포함)도 회전 전에 읽어 둔다. 회전 뒤에는 이 값으로 edit만 한다.
items="$(op item list --vault "$vault" --format json)"
item_id="$(printf '%s' "$items" | jq -er --arg t "$title" '[.[] | select(.title == $t)] | if length == 1 then .[0].id else empty end')"
# 출력 항목이 Access 항목과 같으면 회전 결과가 Access 자격증명을 덮어쓴다. 실제 항목 ID로 여기서만 판정한다.
[ "$item_id" != "$access_id" ] || { echo "CHUTE_OP_ACCESS_ITEM and output item '$title' must differ (same 1Password item)" >&2; exit 1; }
item_json="$(op item get "$item_id" --vault "$vault" --format json --reveal)"
# 같은 이름의 칸이 둘 이상이면 어느 칸을 덮어쓸지 정할 수 없으므로 회전 전에 멈춘다.
for label in credential "get_only inbox URL"; do
  n="$(printf '%s' "$item_json" | jq --arg l "$label" '[.fields[]? | select(.label == $l)] | length')"
  [ "$n" -le 1 ] || { echo "item '$title' has $n fields labeled '$label'; resolve by hand" >&2; exit 1; }
done

# 3) 회전하고 저장
# 회전 요청 직전에 건다. curl이 끊기거나 응답 파싱이 실패해도 회전됐을 수 있다.
trap 'echo "token may already be rotated; the old token may be invalid. Re-run: scripts/agent-token-to-op.sh '"$id"'" >&2' ERR
response="$(access_curl -X POST "$base/api/admin/agents/$id/token")"
token="$(printf '%s' "$response" | jq -er '.token')"
unset response cid secret agents

inbox=""
[ "$transport" = "get_only" ] && inbox="$base/g/$token/inbox"

printf '%s' "$item_json" |
  T="$token" U="$inbox" jq '
    def put($label; $type; $v):
      if any(.fields[]?; .label == $label)
      then (.fields[] | select(.label == $label)) |= (.value = $v | .type = $type)
      else .fields += [{label: $label, type: $type, value: $v}] end;
    put("credential"; "CONCEALED"; env.T)
    | if env.U != "" then put("get_only inbox URL"; "CONCEALED"; env.U) else . end' |
  op item edit "$item_id" --vault "$vault" >/dev/null

# 저장된 값이 방금 발급한 토큰과 같은지만 확인한다(값은 찍지 않는다).
stored="$(op item get "$item_id" --vault "$vault" --fields label=credential --reveal)"
if [ "$stored" = "$token" ]; then result="일치"; else result="불일치"; fi
unset stored token inbox
echo "1Password 항목: $title ($vault), 1Password 저장값 = 발급 토큰: $result"
[ "$result" = "일치" ]
