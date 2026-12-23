import { hourlyQuotaGuard, checkHourlyQuota } from './policy';
import { atomic, rows, stmt, commandGuard } from '../core/db';
import { normalizeReport } from '../core/summary';
import { Fault, required, type AgentRow, type Env, type Input, type TicketRow } from '../core/types';
import { leaderId, emitResult } from './results';
export const stampProvenance = (type: 'human' | 'system' | 'agent') => ({
  author_type: type,
  trust: { human: 'human_direct', system: 'system_event', agent: 'agent_report' }[type],
});

export type Actor = AgentRow | 'human' | 'system';
export type Action = 'claim' | 'complete' | 'fail' | 'cancel' | 'timeout' | 'disable';
export const ALLOWED_TRANSITIONS = {
  claim: { from: ['open'], to: 'claimed', description: 'Lease an assigned task' },
  reclaim_lease: { from: ['claimed'], to: 'open', description: 'Release an expired lease' },
  transfer_leader: { from: ['open', 'claimed'], to: 'open', description: 'Transfer role-owned work' },
  promote_parent: { from: ['open', 'claimed'], to: 'open', description: 'Convert a task to a parent' },
  complete: { from: ['open', 'claimed'], to: 'done', description: 'Record completion' },
  fail: { from: ['open', 'claimed'], to: 'failed', description: 'Record failure' },
  cancel: { from: ['open', 'claimed'], to: 'cancelled', description: 'Cancel work' },
  timeout: { from: ['open', 'claimed'], to: 'timed_out', description: 'Expire overdue work' },
  disable: { from: ['open', 'claimed'], to: 'cancelled', description: 'Close disabled worker tasks' },
  parent_closed: { from: ['open', 'claimed'], to: 'cancelled', description: 'Close outstanding children' },
  all_children_cancelled: {
    from: ['open', 'claimed'],
    to: 'cancelled',
    description: 'Close parent after final cancellation',
  },
} as const;
function transitionRule(action: keyof typeof ALLOWED_TRANSITIONS) {
  const rule = ALLOWED_TRANSITIONS[action];
  return { ...rule, predicate: `status IN (${rule.from.map(() => '?').join(',')})` };
}
export function claimStatement(e: Env, agentId: string, now: number, id?: string) {
  const r = transitionRule('claim');
  return stmt(
    e,
    `UPDATE tickets SET status=?,claim_until=?,claimed_at=COALESCE(claimed_at,?),last_op_nonce=? WHERE ${r.predicate}
    AND kind='task' AND waiting_question_id IS NULL AND to_id=? AND EXISTS(SELECT 1 FROM agents WHERE id=? AND enabled=1)
    ${id === undefined ? '' : 'AND id=?'}`,
    r.to,
    now + 15 * 60000,
    now,
    crypto.randomUUID(),
    ...r.from,
    agentId,
    agentId,
    ...(id === undefined ? [] : [id]),
  );
}
export const claimOpenTasksStatement = (e: Env, agentId: string, now: number) =>
  claimStatement(e, agentId, now);

// 읽음 표시(P2): seq 트리거 대상 칸이 아니고, atomic을 거치지 않아 깨움 배달도 일으키지 않는다.
export const markFetchedStatement = (e: Env, ids: string[], now: number) =>
  stmt(
    e,
    'UPDATE tickets SET fetched_at=? WHERE id IN (SELECT value FROM json_each(?)) AND fetched_at IS NULL',
    now,
    JSON.stringify(ids),
  );

export function waitForReplyStatement(e: Env, id: string, messageId: string) {
  return stmt(
    e,
    `UPDATE tickets SET status='open',claim_until=NULL,waiting_question_id=?,last_op_nonce=?
    WHERE id=? AND EXISTS(SELECT 1 FROM ticket_replies WHERE id=?)`,
    messageId, messageId, id, messageId,
  );
}
export function resumeFromReplyStatement(e: Env, id: string, messageId: string, questionId: string, now: number) {
  return stmt(
    e,
    `UPDATE tickets SET waiting_question_id=NULL,last_op_nonce=?,
    deadline_at=deadline_at+max(0,?-(SELECT created_at FROM ticket_replies WHERE id=?))
    WHERE id=? AND EXISTS(SELECT 1 FROM ticket_replies WHERE id=?)`,
    messageId, now, questionId, id, messageId,
  );
}
export function reclaimExpiredLeasesStatement(e: Env, now: number) {
  const r = transitionRule('reclaim_lease');
  return stmt(
    e,
    `UPDATE tickets SET status=?,claim_until=NULL WHERE ${r.predicate} AND claim_until<=?`,
    r.to,
    ...r.from,
    now,
  );
}
export function transferLeaderTicketsStatement(
  e: Env,
  newLeaderId: string,
  guardSql: string,
  guardArgs: unknown[],
) {
  const r = transitionRule('transfer_leader');
  return stmt(
    e,
    `UPDATE tickets SET to_id=?,status=?,claim_until=NULL WHERE owner_role='leader' AND ${r.predicate} AND ${guardSql}`,
    newLeaderId,
    r.to,
    ...r.from,
    ...guardArgs,
  );
}
export function promoteParentStatement(
  e: Env,
  key: string,
  nonce: string,
  sealed: number,
  mode: string,
  id: string,
  leader: string,
  guardSql: string,
  guardArgs: unknown[],
) {
  const r = transitionRule('promote_parent');
  return stmt(
    e,
    `UPDATE tickets SET kind='parent',status=?,claim_until=NULL,dispatch_key=?,dispatch_id=?,last_op_nonce=?,sealed=?,wake_mode=?
    WHERE id=? AND to_id=? AND owner_role='leader' AND kind='task' AND waiting_question_id IS NULL AND ${r.predicate} AND ${guardSql}`,
    r.to,
    key,
    nonce,
    nonce,
    sealed,
    mode,
    id,
    leader,
    ...r.from,
    ...guardArgs,
  );
}
const open = "status IN ('open','claimed')";
const expiry =
  "(? + 86400000*COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key='ttl_days'),14))";
const allCancelled =
  "NOT EXISTS(SELECT 1 FROM tickets c WHERE c.parent_id=t.parent_id AND c.status!='cancelled')";
export function closingStatements(
  e: Env,
  actor: Actor,
  action: Exclude<Action, 'claim'>,
  id: string,
  p: Input,
  nonce: string,
  inbound = false,
  now = Date.now(),
) {
  const target = inbound
    ? "(SELECT ticket_id FROM inbound_events WHERE claim_nonce=? AND outcome='applied')"
    : '?';
  const agent = typeof actor === 'object' ? actor : null,
    who = agent?.id ?? String(actor);
  const type = stampProvenance(agent ? 'agent' : actor === 'system' ? 'system' : 'human');
  const main = transitionRule(action);
  const child = transitionRule('parent_closed');
  const parent = transitionRule('all_children_cancelled');
  const reason = {
    complete: agent ? 'complete' : 'manual',
    fail: 'fail',
    cancel: agent ? 'leader_cancelled' : 'manual',
    timeout: 'timeout',
    disable: 'agent_disabled',
  }[action];
  const report = normalizeReport(String(p.summary ?? p.reason ?? ''), String(p.detail ?? ''));
  const result = crypto.randomUUID();
  let guard = '1';
  const guards: unknown[] = [];
  if (agent) {
    guard =
      action === 'cancel'
        ? `?=${leaderId} AND (created_author_type='agent' OR owner_role='leader')`
        : `to_id=? AND EXISTS(SELECT 1 FROM agents WHERE id=tickets.to_id AND enabled=1) AND waiting_question_id IS NULL AND (status='claimed' OR kind='parent' OR EXISTS(SELECT 1 FROM agents WHERE id=to_id AND scope='get_only'))`;
    const quota = hourlyQuotaGuard(agent, 1, now);
    guard += ' AND ' + (action === 'cancel' ? `(owner_role IS NULL OR ${quota.sql})` : quota.sql);
    guards.push(who, ...quota.args);
  }
  if (action === 'timeout') {
    guard = 'deadline_at<=? AND waiting_question_id IS NULL';
    guards.push(now);
  }
  if (action === 'disable')
    guard = 'owner_role IS NULL AND EXISTS(SELECT 1 FROM agents WHERE id=tickets.to_id AND enabled=0)';
  const final = agent && action !== 'disable' ? "t.owner_role IS 'leader'" : '0';
  const skip = agent && action === 'cancel' ? 't.owner_role IS NULL' : '0';
  const ops = [
    stmt(
      e,
      `UPDATE tickets SET status=?,close_reason=?,closed_at=?,expires_at=${expiry},last_op_nonce=?,claim_until=NULL,waiting_question_id=NULL WHERE id=${target} AND ${main.predicate} AND ${guard} AND ${commandGuard(e)}`,
      main.to,
      reason,
      now,
      now,
      nonce,
      id,
      ...main.from,
      ...guards,
    ),
    stmt(
      e,
      `UPDATE tickets SET status=?,close_reason='parent_closed',closed_at=?,expires_at=${expiry},last_op_nonce=?,claim_until=NULL,waiting_question_id=NULL
      WHERE parent_id=${target} AND ${child.predicate} AND EXISTS(SELECT 1 FROM tickets WHERE id=${target} AND last_op_nonce=?)`,
      child.to,
      now,
      now,
      nonce,
      id,
      ...child.from,
      id,
      nonce,
    ),
    stmt(
      e,
      `INSERT INTO results(id,ticket_id,thread_id,kind,audience,to_id,author_id,author_type,trust,outcome,summary,detail,created_at,last_op_nonce)
      SELECT ?,t.id,t.thread_id,CASE WHEN ${final} THEN 'final' ELSE 'closed' END,CASE WHEN ${final} OR created_author_type='human' THEN 'human' ELSE 'leader' END,
      CASE WHEN NOT(${final}) AND created_author_type='agent' THEN ${leaderId} END,?,?,?,status,?,?,?,? FROM tickets t WHERE id=${target} AND last_op_nonce=? AND NOT(${skip})
      AND NOT(t.parent_id IS NOT NULL AND created_author_type='agent' AND ${allCancelled})`,
      result,
      who,
      type.author_type,
      type.trust,
      actor === 'system' ? null : report.summary,
      actor === 'system' ? null : report.detail,
      now,
      nonce,
      id,
      nonce,
    ),
    emitResult(e, nonce),
    stmt(
      e,
      `INSERT INTO channel_outbox(id,event_key,kind,thread_id,ref_id,skip_channel,state,next_try_at,created_at)
      SELECT ?, 'update:'||t.id||':'||t.status,CASE WHEN r.audience='human' THEN 'notify' ELSE 'update' END,t.thread_id,COALESCE(r.id,t.id),?,'pending',?,?
      FROM tickets t LEFT JOIN results r ON r.id=? WHERE t.id=${target} AND t.last_op_nonce=?`,
      crypto.randomUUID(),
      actor === 'human' ? String(p.source ?? 'api') : null,
      now,
      now,
      result,
      id,
      nonce,
    ),
    stmt(
      e,
      `UPDATE tickets SET status=?,close_reason='all_children_cancelled',closed_at=?,expires_at=${expiry},last_op_nonce=? WHERE id=(
      SELECT parent_id FROM tickets t WHERE id=${target} AND last_op_nonce=? AND ${allCancelled}) AND ${parent.predicate}`,
      parent.to,
      now,
      now,
      nonce,
      id,
      nonce,
      ...parent.from,
    ),
    stmt(
      e,
      `UPDATE results SET acked_at=? WHERE acked_at IS NULL AND audience='leader' AND (
        (kind='human_task' AND ticket_id IN (SELECT id FROM tickets WHERE last_op_nonce=?))
        OR ticket_id IN (SELECT child.id FROM tickets child JOIN tickets parent ON parent.id=child.parent_id
          WHERE parent.last_op_nonce=?))`,
      now,
      nonce,
      nonce,
    ),
    stmt(
      e,
      `INSERT INTO results(id,ticket_id,thread_id,kind,audience,author_id,author_type,trust,outcome,created_at,last_op_nonce)
      SELECT ?,id,thread_id,'closed','human','system','system','system_event','cancelled',?,? FROM tickets
      WHERE last_op_nonce=? AND close_reason='all_children_cancelled' AND created_author_type='human'`,
      crypto.randomUUID(),
      now,
      nonce,
      nonce,
    ),
    stmt(
      e,
      `INSERT INTO channel_outbox(id,event_key,kind,thread_id,ref_id,state,next_try_at,created_at)
      SELECT ?,'update:'||t.id||':cancelled',CASE WHEN created_author_type='human' THEN 'notify' ELSE 'update' END,t.thread_id,COALESCE(r.id,t.id),'pending',?,?
      FROM tickets t LEFT JOIN results r ON r.ticket_id=t.id AND r.kind='closed' WHERE t.last_op_nonce=? AND close_reason='all_children_cancelled'`,
      crypto.randomUUID(),
      now,
      now,
      nonce,
    ),
  ];
  return ops;
}
export async function transition(e: Env, actor: Actor, action: Action, p: Input) {
  const id = required(p.id ?? p.ticket_id, 'id'),
    agent = typeof actor === 'object' ? actor : null;
  if (action === 'claim') {
    if (!agent) throw new Fault(403, 'forbidden');
    const res = await claimStatement(e, agent.id, Date.now(), id).run();
    if (!res.meta.changes) throw new Fault(409, 'not_claimable');
    return { ok: true, id, status: 'claimed' };
  }
  const now = Date.now();
  const [updated] = await atomic(
    e,
    closingStatements(e, actor, action, id, p, crypto.randomUUID(), false, now),
  );
  const t = await stmt(e, 'SELECT * FROM tickets WHERE id=?', id).first<TicketRow>();
  if (!t) throw new Fault(404, 'not_found');
  if (
    agent &&
    action === 'cancel' &&
    (!(await stmt(e, `SELECT 1 WHERE ?=${leaderId}`, agent.id).first()) ||
      (!t.owner_role && t.created_author_type === 'human'))
  )
    throw new Fault(403, 'forbidden');
  if (agent && action !== 'cancel' && t.to_id !== agent.id) throw new Fault(403, 'forbidden');
  if (
    !updated.meta.changes &&
    !(action === 'cancel' && agent && t.close_reason === 'leader_cancelled') &&
    !(
      agent?.scope === 'get_only' &&
      ((action === 'complete' && t.close_reason === 'complete') ||
        (action === 'fail' && t.close_reason === 'fail'))
    )
  ) {
    if (
      t.kind === 'task' &&
      t.status === 'open' &&
      agent?.scope === 'full' &&
      (action === 'complete' || action === 'fail')
    )
      throw new Fault(409, 'not_claimed', 'claim ticket before completing');
    if (agent && ['open', 'claimed'].includes(t.status) && (action !== 'cancel' || t.owner_role === 'leader'))
      await checkHourlyQuota(e, agent, 1, now);
    throw new Fault(409, t.close_reason === 'parent_closed' ? 'parent_closed' : 'closed');
  }
  if (action !== 'cancel' || !agent) return { ok: true, id, status: t.status };
  if (!t.parent_id) return { ok: true, id, status: t.status, parent_ready: false, unacked_result_ids: [] };
  const ready = await stmt(
    e,
    `SELECT id FROM tickets WHERE id=? AND status='open' AND NOT EXISTS(SELECT 1 FROM tickets WHERE parent_id=? AND ${open})`,
    t.parent_id,
    t.parent_id,
  ).first();
  const pending = ready
    ? await rows<{ id: string }>(
        stmt(
          e,
          'SELECT r.id FROM results r JOIN tickets t ON t.id=r.ticket_id WHERE t.parent_id=? AND r.to_id=? AND r.acked_at IS NULL',
          t.parent_id,
          agent.id,
        ),
      )
    : [];
  return {
    ok: true,
    id,
    status: t.status,
    parent_ready: Boolean(ready),
    unacked_result_ids: pending.map((r) => r.id),
  };
}
