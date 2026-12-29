import { transferLeaderTicketsStatement } from './transition';
import { atomic, rows, stmt, write, commandGuard, withClaim } from '../core/db';
import { randomToken, sha256Hex } from '../core/crypto';
import { isPaused } from './auth';
import { Fault, MENTION_TOKEN, record, required, type AgentRow, type Env, type Input } from '../core/types';
import { closingStatements } from './transition';
export async function listAgents(e: Env, workersOnly = false) {
  const agents = await rows<{
    id: string;
    display_name: string;
    icon_url: string | null;
    role: string;
    enabled: number;
    leader_eligible: number;
    transport: string;
    scope: string;
    capabilities: string;
    policy: string;
  }>(
    stmt(
      e,
      "SELECT id,display_name,icon_url,role,enabled,leader_eligible,transport,scope,capabilities,policy FROM agents WHERE ?=0 OR (enabled=1 AND role='worker') ORDER BY id",
      Number(workersOnly),
    ),
  );
  return agents.map(({ policy, capabilities, ...agent }) => ({
    ...agent,
    capabilities: JSON.parse(capabilities),
    active_hours: JSON.parse(policy).active_hours ?? null,
  }));
}
// 리더 경로는 쓰기 시점에도 호출자가 현재 리더이고 일시정지가 아님을 WHERE에서 다시 확인한다(authorize·gate 뒤에 바뀔 수 있다).
// 바인딩은 호출자 id 하나이고 문장의 맨 끝에 둔다.
const LEADER_CALLER_GUARD = `EXISTS(SELECT 1 FROM agents WHERE id=? AND role='leader' AND enabled=1) AND NOT EXISTS(SELECT 1 FROM settings WHERE key='global_pause' AND value='1')`;
// 리더 경로의 쓰기가 0행일 때 호출자 쪽 원인을 가린다. 호출자 원인이 아니면 그냥 돌아간다.
async function throwIfCallerDenied(e: Env, leaderId: string) {
  const caller = await stmt(e, "SELECT 1 FROM agents WHERE id=? AND role='leader' AND enabled=1", leaderId).first();
  if (!caller) throw new Fault(403, 'forbidden');
  if (await isPaused(e)) throw new Fault(409, 'paused');
}
// addAgent와 updateAgentProfile이 함께 쓰는 검증(E1).
const RESERVED_NAMES = ['human', 'system', 'leader'];
const validDisplayName = (name: string) =>
  new RegExp('^' + MENTION_TOKEN.source + '$').test(name) && !RESERVED_NAMES.includes(name);
const validIconUrl = (v: unknown) => typeof v === 'string' && URL.canParse(v) && new URL(v).protocol === 'https:';
// 이름 겹침 규칙의 한 곳(N1). 이름은 멘션 대상을 고르는 키라서 다른 켜진 에이전트의 이름이나 다른 에이전트의 id와 겹치면 안 된다.
// 바인딩은 자기 id, 이름, 이름 순서다.
const NAME_FREE_SQL =
  'NOT EXISTS(SELECT 1 FROM agents o WHERE o.id!=? AND (o.id=? OR (o.enabled=1 AND o.display_name=?)))';
// 등록에서만: 새 id가 다른 켜진 에이전트의 이름과 같으면 그 이름을 부른 멘션이 새 에이전트로 간다(바인딩은 자기 id, id).
const NEW_ID_FREE_SQL = 'NOT EXISTS(SELECT 1 FROM agents o WHERE o.id!=? AND o.enabled=1 AND o.display_name=?)';
// 등록의 이름 판정 한 곳(N1). addAgent의 INSERT와 Slack add의 claim 조건이 같은 조각을 쓴다.
export const newAgentNameFree = (id: string, displayName: string) => ({
  sql: `${NAME_FREE_SQL} AND ${NEW_ID_FREE_SQL}`,
  values: [id, displayName, displayName, id, id],
});
type AddOptions = { issueToken: false; leaderId: string };
export async function addAgent(e: Env, p: Input): Promise<{ id: string; token: string }>;
export async function addAgent(e: Env, p: Input, opts: AddOptions): Promise<{ id: string }>;
export async function addAgent(e: Env, p: Input, opts?: AddOptions): Promise<{ id: string; token?: string }> {
  const id = required(p.id, 'id'),
    transport = required(p.transport, 'transport'),
    token = randomToken();
  const displayName = String(p.display_name ?? id).trim();
  if (
    !/^[\w-]{1,64}$/.test(id) ||
    RESERVED_NAMES.includes(id) ||
    !validDisplayName(displayName) ||
    !['rest', 'mcp_pull', 'mcp_events', 'get_only'].includes(transport)
  )
    throw new Fault(400, 'invalid_agent');
  if (p.icon_url !== undefined && !validIconUrl(p.icon_url)) throw new Fault(400, 'invalid_icon');
  if (
    p.capabilities !== undefined &&
    (!Array.isArray(p.capabilities) || !p.capabilities.every((x) => typeof x === 'string'))
  )
    throw new Fault(400, 'invalid_capabilities');
  // 기본값으로 켜진 상태로 시작한다: 깨우기 켜짐, 하루 종일 활동. 명시한 값만 덮는다.
  const policy = {
    email_wake: true,
    ...record(p.policy ?? {}),
    ...(p.active_hours === undefined ? {} : { active_hours: p.active_hours }),
  };
  validatePolicy(policy);
  const nameFree = newAgentNameFree(id, displayName);
  const callerGuard = opts ? LEADER_CALLER_GUARD : '1';
  const r = await write(
    e,
    stmt(
      e,
      `INSERT INTO agents(id,display_name,icon_url,role,transport,scope,capabilities,policy,token_hash,created_at) SELECT ?,?,?,'worker',?,?,?,?,?,? WHERE ${commandGuard(e)} AND ${nameFree.sql} AND ${callerGuard} ON CONFLICT(id) DO NOTHING`,
      id,
      displayName,
      p.icon_url ?? null,
      transport,
      transport === 'get_only' ? 'get_only' : 'full',
      JSON.stringify(p.capabilities ?? []),
      JSON.stringify(policy),
      await sha256Hex(token),
      Date.now(),
      ...nameFree.values,
      ...(opts ? [opts.leaderId] : []),
    ),
  );
  if (!r.meta.changes) {
    if (opts) await throwIfCallerDenied(e, opts.leaderId);
    const exists = await stmt(e, 'SELECT 1 FROM agents WHERE id=?', id).first();
    throw new Fault(409, exists ? 'already_exists' : 'display_name_taken');
  }
  return opts ? { id } : { id, token };
}
// 리더 경로: 워커만 만들고 토큰은 돌려주지 않는다. 토큰은 사람이 rotateToken(admin 'token')으로 발급한다.
export async function registerAgent(e: Env, a: AgentRow, p: Input) {
  if (p.role !== undefined && p.role !== 'worker') throw new Fault(400, 'invalid_role');
  let id: string;
  try {
    ({ id } = await addAgent(
      e,
      { id: p.id, display_name: p.display_name, transport: p.transport, active_hours: p.active_hours },
      { issueToken: false, leaderId: a.id },
    ));
  } catch (err) {
    if (err instanceof Fault && err.message === 'paused') return { paused: 1 };
    throw err;
  }
  return {
    id,
    token_issued: false,
    hint: `A human must issue the token: node src/cli/chute.ts token ${id} (or scripts/agent-token-to-op.sh ${id} with 1Password)`,
  };
}
function validatePolicy(policy: Input) {
  if (policy.email_wake !== undefined && typeof policy.email_wake !== 'boolean')
    throw new Fault(400, 'invalid_policy');
  if (
    policy.max_per_hour !== undefined &&
    (!Number.isSafeInteger(policy.max_per_hour) || Number(policy.max_per_hour) < 1)
  )
    throw new Fault(400, 'invalid_rate');
  if (
    policy.active_hours !== undefined &&
    (typeof policy.active_hours !== 'string' ||
      !/^(?:[01]\d|2[0-3])-(?:[01]\d|2[0-4])$/.test(policy.active_hours))
  )
    throw new Fault(400, 'invalid_hours');
}

// opts가 있으면 리더 경로다: 대상은 enabled worker뿐이고 호출자가 지금 리더이며 일시정지가 아니어야 커밋한다.
export async function updateAgentPolicy(e: Env, id: string, p: Input, opts?: { leaderId: string }) {
  const patch = { email_wake: p.email_wake, active_hours: p.active_hours, max_per_hour: p.max_per_hour };
  validatePolicy({
    ...patch,
    active_hours: patch.active_hours ?? undefined,
    max_per_hour: patch.max_per_hour ?? undefined,
  });
  const r = await write(
    e,
    stmt(
      e,
      `UPDATE agents SET policy=json_patch(policy, ?) WHERE id=? AND enabled=1 AND ${commandGuard(e)}${opts ? ` AND role='worker' AND ${LEADER_CALLER_GUARD}` : ''}`,
      JSON.stringify(patch),
      id,
      ...(opts ? [opts.leaderId] : []),
    ),
  );
  if (!r.meta.changes) {
    if (opts) await throwIfCallerDenied(e, opts.leaderId);
    throw new Fault(404, 'inactive_agent');
  }
  return { id };
}
const LEADER_POLICY_KEYS = ['email_wake', 'active_hours', 'max_per_hour'];
// 리더 경로: 워커의 email_wake·active_hours·max_per_hour만 바꾼다. 그 밖의 키는 조용히 버리지 않고 거부한다.
export async function setAgentPolicy(e: Env, a: AgentRow, p: Input) {
  const extra = Object.keys(p).filter(
    (k) => p[k] !== undefined && !['id', 'idempotencyKey', 'idem_key', ...LEADER_POLICY_KEYS].includes(k),
  );
  if (extra.length || !LEADER_POLICY_KEYS.some((k) => p[k] !== undefined)) throw new Fault(400, 'invalid_policy');
  try {
    return await updateAgentPolicy(e, required(p.id, 'id'), p, { leaderId: a.id });
  } catch (err) {
    if (err instanceof Fault && err.message === 'paused') return { paused: 1 };
    throw err;
  }
}

// 사람 admin과 리더 경로가 함께 쓰는 표시 이름·아이콘 수정(E1). opts가 있으면 리더 경로다.
// 대상은 켜진 에이전트다. 이름은 멘션 대상을 고르는 키라서 다른 켜진 에이전트의 이름이나 다른 에이전트의 id와 겹치면 거부한다(E3, UPDATE 조건).
export async function updateAgentProfile(e: Env, id: string, p: Input, opts?: { leaderId: string }) {
  const extra = Object.keys(p).filter(
    (k) => p[k] !== undefined && !['id', 'idempotencyKey', 'idem_key', 'display_name', 'icon_url'].includes(k),
  );
  if (extra.length || (p.display_name === undefined && p.icon_url === undefined)) throw new Fault(400, 'invalid_profile');
  let name: string | undefined;
  if (p.display_name !== undefined) {
    if (typeof p.display_name !== 'string' || !validDisplayName((name = p.display_name.trim())))
      throw new Fault(400, 'invalid_profile');
  }
  if (p.icon_url !== undefined && p.icon_url !== null && !validIconUrl(p.icon_url)) throw new Fault(400, 'invalid_icon');
  const sets: string[] = [],
    values: unknown[] = [];
  if (name !== undefined) (sets.push('display_name=?'), values.push(name));
  if (p.icon_url !== undefined) (sets.push('icon_url=?'), values.push(p.icon_url));
  const nameFree =
    name === undefined
      ? '1'
      : NAME_FREE_SQL;
  // 결과는 같은 문장의 RETURNING으로 받는다(커밋과 응답이 갈라지지 않는다).
  const [row] = await rows<{ id: string; display_name: string; icon_url: string | null }>(
    stmt(
      e,
      `UPDATE agents SET ${sets.join(',')} WHERE id=? AND enabled=1 AND ${commandGuard(e)} AND ${nameFree}${opts ? ` AND ${LEADER_CALLER_GUARD}` : ''} RETURNING id,display_name,icon_url`,
      ...values,
      id,
      ...(name === undefined ? [] : [id, name, name]),
      ...(opts ? [opts.leaderId] : []),
    ),
  );
  if (!row) {
    if (opts) await throwIfCallerDenied(e, opts.leaderId);
    const active = await stmt(e, 'SELECT 1 FROM agents WHERE id=? AND enabled=1', id).first();
    throw new Fault(active ? 409 : 404, active ? 'display_name_taken' : 'inactive_agent');
  }
  return row;
}
// 리더 경로: 켜진 에이전트(자기 자신 포함)의 이름과 아이콘을 바꾼다. 일시정지는 {paused:1}이다.
export async function setAgentProfile(e: Env, a: AgentRow, p: Input) {
  try {
    return await updateAgentProfile(e, required(p.id, 'id'), p, { leaderId: a.id });
  } catch (err) {
    if (err instanceof Fault && err.message === 'paused') return { paused: 1 };
    throw err;
  }
}

function revokeOAuth(e: Env, id: string, disabledOnly = false) {
  const guard = disabledOnly ? 'AND EXISTS(SELECT 1 FROM agents WHERE id=? AND enabled=0)' : '';
  return ['oauth_tokens', 'oauth_refresh_tokens'].map((table) =>
    stmt(
      e,
      `UPDATE ${table} SET revoked_at=? WHERE agent_id=? AND revoked_at IS NULL AND ${commandGuard(e)} ${guard}`,
      Date.now(),
      id,
      ...(disabledOnly ? [id] : []),
    ),
  );
}
export async function rotateToken(e: Env, id: string) {
  const token = randomToken();
  const [r] = await atomic(e, [
    stmt(
      e,
      `UPDATE agents SET token_hash=? WHERE id=? AND enabled=1 AND ${commandGuard(e)}`,
      await sha256Hex(token),
      id,
    ),
    ...revokeOAuth(e, id),
    stmt(e, `DELETE FROM oauth_codes WHERE agent_id=? AND ${commandGuard(e)}`, id),
  ]);
  if (!r.meta.changes) throw new Fault(404, 'inactive_agent');
  return { id, token };
}
export async function setLeaderEligibility(e: Env, id: string, value: unknown) {
  if (![true, false, 1, 0].includes(value as boolean)) throw new Fault(400, 'invalid_eligibility');
  const r = await write(
    e,
    stmt(
      e,
      `UPDATE agents SET leader_eligible=? WHERE id=? AND scope='full' AND (role='worker' OR ?=1) AND ${commandGuard(e)}`,
      Number(value),
      id,
      Number(value),
    ),
  );
  if (!r.meta.changes) throw new Fault(409, 'ineligible');
  return { id };
}
export async function setLeader(e: Env, id: string) {
  const valid = `${commandGuard(e)} AND EXISTS(SELECT 1 FROM agents WHERE id=? AND role='worker' AND enabled=1 AND scope='full' AND transport!='get_only' AND leader_eligible=1)
    AND NOT EXISTS(SELECT 1 FROM tickets WHERE to_id=? AND owner_role IS NULL AND status IN ('open','claimed'))`;
  const [, , , , promoted, leader] = await atomic(e, [
    stmt(
      e,
      `UPDATE subscriptions SET state='revoked' WHERE agent_id IN (SELECT id FROM agents WHERE role='leader') AND state IN ('active','pending_verify') AND ${valid}`,
      id,
      id,
    ),
    transferLeaderTicketsStatement(e, id, valid, [id, id]),
    stmt(
      e,
      `UPDATE results SET to_id=? WHERE audience='leader' AND acked_at IS NULL AND ${valid}`,
      id,
      id,
      id,
    ),
    stmt(e, `UPDATE agents SET role='worker' WHERE role='leader' AND ${valid}`, id, id),
    stmt(e, `UPDATE agents SET role='leader' WHERE id=? AND ${valid}`, id, id, id),
    stmt(e, "SELECT id FROM agents WHERE role='leader' AND id=?", id),
  ]);
  if (!leader.results.length) {
    const pinned = await stmt(
      e,
      "SELECT 1 FROM tickets WHERE to_id=? AND owner_role IS NULL AND status IN ('open','claimed') LIMIT 1",
      id,
    ).first();
    throw new Fault(409, pinned ? 'has_open_worker_tickets' : 'not_leader_eligible');
  }
  return { id, changed: Boolean(promoted.meta.changes) };
}
export async function disableAgent(e: Env, id: string, event?: { source: string; key: string }) {
  const active = "id=? AND role='worker' AND enabled=1";
  const pinned = "to_id=? AND owner_role IS NULL AND status IN ('open','claimed')";
  const stable = `NOT EXISTS(SELECT 1 FROM tickets WHERE ${pinned} AND id NOT IN (SELECT value FROM json_each(?)))`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const tickets = await rows<{ id: string }>(stmt(e, `SELECT id FROM tickets WHERE ${pinned}`, id));
    const ids = JSON.stringify(tickets.map((t) => t.id));
    const disable = async (scope: Env) => {
      const [updated] = await atomic(scope, [
        stmt(
          scope,
          `UPDATE agents SET enabled=0,revoked_at=? WHERE ${active} AND ${stable} AND ${commandGuard(scope)}`,
          Date.now(),
          id,
          id,
          ids,
        ),
        ...tickets.flatMap((t) =>
          closingStatements(scope, 'system', 'disable', t.id, {}, crypto.randomUUID()),
        ),
        ...revokeOAuth(scope, id, true),
      ]);
      return updated.meta.changes;
    };
    if (!event) {
      if (await disable(e)) return { id };
      continue;
    }
    const nonce = crypto.randomUUID();
    const exists = `EXISTS(SELECT 1 FROM agents WHERE ${active})`;
    const statement = stmt(
      e,
      `INSERT OR IGNORE INTO inbound_events
      SELECT ?,?,'admin',CASE WHEN ${exists} THEN 'applied' ELSE 'noop' END,NULL,?,?
      WHERE NOT ${exists} OR ${stable}`,
      event.source,
      event.key,
      id,
      nonce,
      Date.now(),
      id,
      id,
      ids,
    );
    try {
      await withClaim(e, { statement, nonce }, disable);
    } catch (error) {
      if (!(error instanceof Fault && error.message === 'event_already_decided')) throw error;
    }
    const decision = await stmt(
      e,
      'SELECT outcome,ticket_id FROM inbound_events WHERE source=? AND event_id=?',
      event.source,
      event.key,
    ).first();
    if (decision) return decision;
  }
  throw new Fault(409, 'not_disabled');
}
