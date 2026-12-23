import { promoteParentStatement } from './transition';
import { hourlyQuotaGuard, checkHourlyQuota } from './policy';
import { atomic, stmt, rows } from '../core/db';
import { required, record, Fault, MENTION_TOKEN, type Env, type Input, type AgentRow } from '../core/types';
import { emitResult, leaderId } from './results';
import { summary } from '../core/summary';

export { stampProvenance } from './transition';
export const resolveRecipient = (alias: unknown) =>
  required(required(alias ?? '@leader', 'to').replace(/^@/, '').trim(), 'to');
const matchRecipient = (expr: string, table = 'agents') =>
  `(${table}.id=${expr} OR (${expr}!='leader' AND ${table}.display_name=${expr} AND NOT EXISTS(SELECT 1 FROM agents _id WHERE _id.enabled=1 AND _id.id=${expr}) AND (SELECT count(*) FROM agents _dn WHERE _dn.enabled=1 AND _dn.display_name=${expr})=1))`;
const recipient = `enabled=1 AND ((?='leader' AND role='leader') OR ${matchRecipient('?')})`;
const workerRecipient = `role='worker' AND enabled=1 AND ${matchRecipient('?')}`;
const matchArgs = (to: string | null) => [to, to, to, to, to];
const day = 86400000;
export type Binding = { channel: string; external: string };
const ticketColumns =
  'id,thread_id,parent_id,kind,from_id,to_id,owner_role,to_alias,created_author_type,created_trust,status,title,body,deadline_at,idem_key,created_at,last_op_nonce,source';
function assigned(e: Env, nonce: string, source: string | null) {
  return stmt(
    e,
    `INSERT INTO channel_outbox(id,event_key,kind,thread_id,ref_id,skip_channel,state,next_try_at,created_at)
    SELECT lower(hex(randomblob(16))),'update:'||id||':'||kind||':open','update',thread_id,id,?,'pending',created_at,created_at FROM tickets WHERE last_op_nonce=?`,
    source,
    nonce,
  );
}
export async function createHumanTask(e: Env, p: Input, source: string, binding?: Binding) {
  const id = crypto.randomUUID(),
    now = Date.now(),
    key = required(p.idempotencyKey, 'idempotencyKey'),
    to = resolveRecipient(p.to ?? p.to_alias);
  const title = required(p.title, 'title'),
    body = String(p.body ?? '');
  const ops = [
    stmt(
      e,
      `INSERT INTO tickets(${ticketColumns}) SELECT ?,?,NULL,'task','human',id,CASE role WHEN 'leader' THEN 'leader' END,?,'human','human_direct','open',?,?,?,?,?,?,?
    FROM agents WHERE ${recipient} ON CONFLICT(from_id,idem_key) DO NOTHING`,
      id,
      id,
      '@' + to,
      title,
      body,
      now + 7 * day,
      key,
      now,
      id,
      source,
      to,
      ...matchArgs(to),
    ),
    stmt(
      e,
      `INSERT INTO results(id,ticket_id,thread_id,kind,audience,to_id,author_id,author_type,trust,summary,detail,created_at,last_op_nonce,source)
      SELECT ?,id,thread_id,'human_task','leader',to_id,'human','human','human_direct',?,?,?,?,? FROM tickets WHERE last_op_nonce=? AND owner_role='leader'`,
      crypto.randomUUID(),
      summary(title),
      body,
      now,
      id,
      source,
      id,
    ),
    emitResult(e, id),
    assigned(e, id, source),
  ];
  if (binding)
    ops.push(
      stmt(
        e,
        'INSERT INTO channel_bindings SELECT thread_id,?,? FROM tickets WHERE last_op_nonce=?',
        binding.channel,
        binding.external,
        id,
      ),
    );
  await atomic(e, ops);
  const row = await stmt(
    e,
    "SELECT id,thread_id AS threadId FROM tickets WHERE from_id='human' AND idem_key=?",
    key,
  ).first();
  if (!row) throw new Fault(400, 'invalid_recipient');
  return row;
}
export async function addHumanMessage(e: Env, p: Input, source: string) {
  const key = required(p.idempotencyKey, 'idempotencyKey'),
    thread = required(p.threadId ?? p.thread_id, 'threadId');
  const id = crypto.randomUUID(),
    now = Date.now(),
    body = required(p.body, 'body'),
    mention = p.to ?? new RegExp('^@(' + MENTION_TOKEN.source + ')(?:\\s|$)').exec(body)?.[1],
    to = mention === undefined ? null : resolveRecipient(mention);
  await atomic(e, [
    stmt(
      e,
      `INSERT INTO messages SELECT ?,?,'human','human','human_direct',?,?,?,?,? WHERE EXISTS(SELECT 1 FROM tickets WHERE thread_id=?)
      AND (NOT EXISTS(SELECT 1 FROM agents WHERE enabled=1 AND display_name=?)
        OR EXISTS(SELECT 1 FROM agents WHERE ${recipient})) ON CONFLICT(idem_key) DO NOTHING`,
      id,
      thread,
      source,
      body,
      id,
      key,
      now,
      thread,
      to,
      to,
      ...matchArgs(to),
    ),
    stmt(
      e,
      `INSERT INTO results(id,thread_id,kind,audience,to_id,author_id,author_type,trust,summary,detail,created_at,last_op_nonce,source)
      SELECT ?,?,'human_message','leader',id,'human','human','human_direct',?,?,?,?,? FROM agents WHERE role='leader' AND ${recipient} AND EXISTS(SELECT 1 FROM messages WHERE last_op_nonce=?)`,
      id,
      thread,
      summary(body),
      body,
      now,
      id,
      source,
      to,
      ...matchArgs(to),
      id,
    ),
    emitResult(e, id),
    stmt(
      e,
      `INSERT INTO tickets(${ticketColumns}) SELECT ?,?,NULL,'task','human',id,NULL,?,'human','human_direct','open',?,?,?,?,?,?,? FROM agents
    WHERE ${workerRecipient} AND EXISTS(SELECT 1 FROM messages WHERE last_op_nonce=?)`,
      crypto.randomUUID(),
      thread,
      '@' + to,
      summary(body),
      body,
      now + 7 * day,
      'msg:' + id,
      now,
      id,
      source,
      ...matchArgs(to),
      id,
    ),
    stmt(
      e,
      `INSERT INTO channel_outbox(id,event_key,kind,thread_id,ref_id,skip_channel,state,next_try_at,created_at) SELECT id,'msg:'||id,'update',thread_id,id,source,'pending',created_at,created_at FROM messages WHERE last_op_nonce=?`,
      id,
    ),
  ]);
  const row = await stmt(e, 'SELECT id FROM messages WHERE idem_key=?', key).first();
  if (!row) {
    if (await stmt(e, 'SELECT 1 FROM tickets WHERE thread_id=?', thread).first())
      throw new Fault(400, 'invalid_recipient');
    throw new Fault(404, 'thread_missing');
  }
  return row;
}
export async function sendTicket(e: Env, a: AgentRow, p: Input) {
  const id = crypto.randomUUID(),
    to = resolveRecipient(p.to),
    now = Date.now(),
    key = required(p.idempotencyKey, 'idempotencyKey'),
    title = required(p.title, 'title'); // 기존처럼 키 조회보다 먼저 검사한다
  // 키 하나는 카드 하나로 한 번 정해진다(P5'): 자기 키는 {id}, 별칭 키(ticket_send_keys)는 {id, duplicate:true}.
  const known = async () => {
    const own = await stmt(
      e,
      `SELECT id FROM tickets WHERE from_id=? AND idem_key=? AND from_id=${leaderId}`,
      a.id,
      key,
    ).first();
    if (own) return own;
    const alias = await stmt(
      e,
      `SELECT t.id FROM ticket_send_keys k JOIN tickets t ON t.id=k.ticket_id
      WHERE k.from_id=? AND k.idem_key=? AND k.from_id=${leaderId}`,
      a.id,
      key,
    ).first<string>('id');
    return alias ? { id: alias, duplicate: true } : null;
  };
  const prior = await known();
  if (prior) return prior;
  const source = p.source_ticket_id === undefined ? null : required(p.source_ticket_id, 'source_ticket_id'),
    given = p.thread_id === undefined ? null : required(p.thread_id, 'thread_id');
  const root = source ? await stmt(e, 'SELECT thread_id FROM tickets WHERE id=?', source).first<string>('thread_id') : null;
  if (source && !root) throw new Fault(404, 'not_found');
  if (source && given && given !== root) throw new Fault(400, 'thread_mismatch');
  if (given && !source && !(await stmt(e, 'SELECT 1 FROM tickets WHERE thread_id=?', given).first()))
    throw new Fault(404, 'thread_missing');
  const thread = root ?? given ?? id,
    recheck = given && !source ? given : null; // 근거 없이 스레드만 이을 때 저장 직전에 다시 본다
  const quota = hourlyQuotaGuard(a, 1, now);
  await atomic(e, [
    stmt(
      e,
      `INSERT INTO tickets(${ticketColumns},source_ticket_id) SELECT ?,?,NULL,'task',?,id,NULL,?,'agent','agent_report','open',?,?,?,?,?,?,NULL,? FROM agents
    WHERE ${workerRecipient} AND ?=${leaderId} AND ${quota.sql}
    AND NOT EXISTS(SELECT 1 FROM ticket_send_keys WHERE from_id=? AND idem_key=?)
    AND (? IS NULL OR EXISTS(SELECT 1 FROM tickets s WHERE s.id=?))
    AND (? IS NULL OR EXISTS(SELECT 1 FROM tickets th WHERE th.thread_id=?)) ON CONFLICT DO NOTHING`,
      id,
      thread,
      a.id,
      '@' + to,
      title,
      String(p.body ?? ''),
      now + 7 * day,
      key,
      now,
      id,
      source,
      ...matchArgs(to),
      a.id,
      ...quota.args,
      a.id,
      key,
      source,
      source,
      recheck,
      recheck,
    ),
    // 같은 근거 + 같은 담당의 열린 카드가 이미 있어 위 INSERT가 막혔으면, 이 키를 그 카드의 별칭으로 기억한다.
    stmt(
      e,
      `INSERT OR IGNORE INTO ticket_send_keys(from_id,idem_key,ticket_id)
      SELECT ?,?,t.id FROM tickets t WHERE ? IS NOT NULL AND t.source_ticket_id=? AND t.status IN ('open','claimed')
      AND t.to_id=(SELECT id FROM agents WHERE ${workerRecipient}) AND NOT (t.from_id=? AND t.idem_key IS ?) AND ?=${leaderId}
      AND NOT EXISTS(SELECT 1 FROM tickets x WHERE x.from_id=? AND x.idem_key=?) LIMIT 1`,
      a.id,
      key,
      source,
      source,
      ...matchArgs(to),
      a.id,
      key,
      a.id,
      a.id,
      key,
    ),
    assigned(e, id, null),
  ]);
  const row = await known();
  if (row) return row;
  if (source && !(await stmt(e, 'SELECT 1 FROM tickets WHERE id=?', source).first()))
    throw new Fault(404, 'not_found');
  if (recheck && !(await stmt(e, 'SELECT 1 FROM tickets WHERE thread_id=?', recheck).first()))
    throw new Fault(404, 'thread_missing');
  if (!(await stmt(e, `SELECT 1 WHERE ?=${leaderId}`, a.id).first())) throw new Fault(403, 'forbidden');
  if (await stmt(e, `SELECT 1 FROM agents WHERE ${workerRecipient}`, ...matchArgs(to)).first())
    await checkHourlyQuota(e, a, 1, now);
  throw new Fault(400, 'invalid_recipient');
}
export async function dispatch(e: Env, a: AgentRow, p: Input) {
  const key = a.id + ':' + required(p.idempotencyKey, 'idempotencyKey'),
    nonce = crypto.randomUUID(),
    now = Date.now();
  if (!Array.isArray(p.children) || !p.children.length || p.children.length > 40)
    throw new Fault(400, 'invalid_children');
  const children = p.children.map(record),
    targets = [...new Set(children.map((c) => resolveRecipient(c.to)))];
  const parentInput = typeof p.parent === 'object' ? record(p.parent) : {};
  const existing =
      p.parent_id ?? p.ticket_id ?? p.parentId ?? (typeof p.parent === 'string' ? p.parent : parentInput.id),
    id = typeof existing === 'string' ? existing : crypto.randomUUID();
  const delta = children.length + (existing ? 0 : 1);
  const quota = hourlyQuotaGuard(a, delta, now);
  const guard = `?=${leaderId} AND (SELECT count(*) FROM json_each(?) j WHERE EXISTS(SELECT 1 FROM agents w WHERE w.enabled=1 AND w.role='worker' AND ${matchRecipient('j.value', 'w')}))=? AND NOT EXISTS(SELECT 1 FROM tickets WHERE dispatch_key=?) AND ${quota.sql}`;
  const args = [a.id, JSON.stringify(targets), targets.length, key, ...quota.args],
    mode = String(p.wake_mode ?? 'on_each'),
    sealed = Number(mode === 'on_all_assigned');
  if (!['on_each', 'on_all_assigned'].includes(mode)) throw new Fault(400, 'invalid_wake_mode');
  const ops = [
    existing
      ? promoteParentStatement(e, key, nonce, sealed, mode, id, a.id, guard, args)
      : stmt(
          e,
          `INSERT INTO tickets(${ticketColumns},dispatch_key,dispatch_id,sealed,wake_mode) SELECT ?,?,NULL,'parent',?,?,'leader','@leader','agent','agent_report','open',?,?,?,NULL,?,?,NULL,?,?,?,? WHERE ${guard}`,
          id,
          id,
          a.id,
          a.id,
          String(p.title ?? parentInput.title ?? '배정'),
          String(p.body ?? parentInput.body ?? ''),
          now + 7 * day,
          now,
          nonce,
          key,
          nonce,
          sealed,
          mode,
          ...args,
        ),
  ];
  for (const child of children) {
    if (child.deadline_at !== undefined && !Number.isSafeInteger(child.deadline_at))
      throw new Fault(400, 'invalid_deadline');
    const to = resolveRecipient(child.to);
    ops.push(
      stmt(
        e,
        `INSERT INTO tickets(${ticketColumns}) SELECT ?,p.thread_id,p.id,'task',?,w.id,NULL,?,'agent','agent_report','open',?,?,COALESCE(?, ?+3600000*COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key='child_deadline_hours'),24)),NULL,?,?,NULL FROM tickets p JOIN agents w ON w.enabled=1 AND w.role='worker' AND ${matchRecipient('?', 'w')} WHERE p.id=? AND p.dispatch_id=?`,
        crypto.randomUUID(),
        a.id,
        '@' + to,
        required(child.title, 'title'),
        String(child.body ?? ''),
        child.deadline_at ?? null,
        now,
        now,
        nonce,
        ...matchArgs(to),
        id,
        nonce,
      ),
    );
  }
  ops.push(assigned(e, nonce, null));
  await atomic(e, ops);
  const parent = await stmt(
    e,
    existing
      ? `SELECT id FROM tickets WHERE id=? AND dispatch_key=? AND ?=${leaderId}`
      : `SELECT id FROM tickets WHERE parent_id IS NULL AND from_id=? AND kind='parent' AND dispatch_key=? AND ?=${leaderId}`,
    existing ? id : a.id,
    key,
    a.id,
  ).first<string>('id');
  if (!parent) {
    if (!(await stmt(e, `SELECT 1 WHERE ?=${leaderId}`, a.id).first())) throw new Fault(403, 'forbidden');
    if (
      !existing ||
      (await stmt(
        e,
        "SELECT 1 FROM tickets WHERE id=? AND to_id=? AND owner_role='leader' AND kind='task' AND status IN ('open','claimed')",
        id,
        a.id,
      ).first())
    )
      await checkHourlyQuota(e, a, delta, now);
    throw new Fault(409, 'not_dispatchable');
  }
  return {
    id: parent,
    children: await rows<{ id: string; to_id: string }>(
      stmt(e, 'SELECT id,to_id FROM tickets WHERE parent_id=?', parent),
    ),
  };
}
