import { hourlyQuotaGuard, checkHourlyQuota } from './policy';
import { rows, stmt, atomic } from '../core/db';
import { ticketConversation } from './ticket-replies';
import { cardView } from './cards';
import { markFetchedStatement } from './transition';
import { normalizeReport } from '../core/summary';
import {
  Fault,
  required,
  type Env,
  type AgentRow,
  type TicketRow,
  type ResultRow,
  type Input,
} from '../core/types';

export const leaderId = "(SELECT id FROM agents WHERE enabled=1 AND role='leader')";
export function emitResult(e: Env, nonce: string) {
  return stmt(
    e,
    `INSERT OR IGNORE INTO wake_events(id,event_key,reason,result_id,state,next_try_at,created_at)
    SELECT lower(hex(randomblob(16))),
      CASE r.kind WHEN 'report' THEN 'report:'||r.id WHEN 'human_task' THEN 'human_task:'||t.id
        WHEN 'human_message' THEN 'human:'||r.id ELSE CASE WHEN parent.wake_mode='on_all_assigned' THEN 'all:'||parent.id ELSE 'each:'||t.id END END,
      CASE r.kind WHEN 'report' THEN 'report' WHEN 'closed' THEN CASE WHEN parent.wake_mode='on_all_assigned' THEN 'all_assigned' ELSE 'each' END ELSE 'human' END,
      r.id,'pending',r.created_at,r.created_at FROM results r LEFT JOIN tickets t ON t.id=r.ticket_id
      LEFT JOIN tickets parent ON parent.id=t.parent_id WHERE r.last_op_nonce=? AND r.audience='leader'
      AND (parent.id IS NULL OR parent.wake_mode='on_each' OR NOT EXISTS(
        SELECT 1 FROM tickets child WHERE child.parent_id=parent.id AND child.status IN ('open','claimed')))`,
    nonce,
  );
}
export async function submitReport(e: Env, a: AgentRow, p: Input) {
  const key = required(p.idempotencyKey, 'idempotencyKey'),
    id = crypto.randomUUID();
  const now = Date.now();
  const quota = hourlyQuotaGuard(a, 1, now);
  const report = normalizeReport(required(p.summary, 'summary'), String(p.detail ?? ''));
  if (p.to && p.to !== '@leader') throw new Fault(403, 'forbidden');
  const thread = p.thread_id === undefined ? null : required(p.thread_id, 'thread_id');
  await atomic(e, [
    stmt(
      e,
      `INSERT INTO results(id,kind,audience,to_id,author_id,author_type,trust,summary,detail,created_at,last_op_nonce,idem_key,thread_id)
    SELECT ?,'report','leader',${leaderId},id,'agent','agent_report',?,?,?,?,?,? FROM agents
    WHERE id=? AND enabled=1 AND role='worker' AND ${leaderId} IS NOT NULL AND ${quota.sql}
    AND (? IS NULL OR EXISTS(SELECT 1 FROM tickets WHERE thread_id=? AND to_id=agents.id)) ON CONFLICT(author_id,idem_key) DO NOTHING`,
      id,
      report.summary,
      report.detail,
      now,
      id,
      key,
      thread,
      a.id,
      ...quota.args,
      thread,
      thread,
    ),
    emitResult(e, id),
    stmt(
      e,
      `INSERT INTO channel_outbox(id,event_key,kind,thread_id,ref_id,state,next_try_at,created_at)
      SELECT id,'update:'||id,'update',thread_id,id,'pending',created_at,created_at FROM results WHERE id=? AND last_op_nonce=?`,
      id,
      id,
    ),
  ]);
  const row = await stmt(e, 'SELECT id,thread_id FROM results WHERE author_id=? AND idem_key=?', a.id, key).first<{
    id: string;
    thread_id: string | null;
  }>();
  // 같은 키를 다른 스레드에 쓰면 성공으로 보이지 않게 한다(재시도는 같은 스레드로 보낸다).
  if (row && thread !== null && row.thread_id !== thread) throw new Fault(409, 'idempotency_conflict');
  if (!row) {
    // 자기 티켓이 없는 스레드는 한도와 상관없이 403이다.
    if (thread && !(await stmt(e, 'SELECT 1 FROM tickets WHERE thread_id=? AND to_id=?', thread, a.id).first()))
      throw new Fault(403, 'forbidden');
    if (
      await stmt(
        e,
        `SELECT 1 FROM agents WHERE id=? AND enabled=1 AND role='worker' AND ${leaderId} IS NOT NULL`,
        a.id,
      ).first()
    )
      await checkHourlyQuota(e, a, 1, now);
    throw new Fault(403, 'forbidden');
  }
  return { id: row.id };
}
export function parseSince(value: unknown) {
  if (value === undefined) return undefined;
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new Fault(400, 'invalid_since');
  return n;
}
export async function renderInbox(e: Env, a: AgentRow, since?: number) {
  // seq는 since를 보낸 호출만 읽는다: since 없는 기존 클라이언트는 쿼리와 응답이 예전과 같다(P6).
  // 읽을 때는 상세보다 먼저 읽는다(P3). 읽은 뒤 바뀐 것은 다음 호출이 본다.
  const seq =
    since === undefined ? undefined : Number((await stmt(e, 'SELECT seq FROM chute_meta WHERE id=1').first('seq')) ?? 0);
  if (seq !== undefined && since === seq) return { changed: false, seq };
  const tickets = await rows<{ id: string; fetched_at: number | null }>(
    stmt(
      e,
      "SELECT id,title,created_trust AS trust,status,kind,fetched_at FROM tickets WHERE to_id=? AND status IN ('open','claimed') AND waiting_question_id IS NULL ORDER BY created_at",
      a.id,
    ),
  );
  const results = await rows(
    stmt(
      e,
      `SELECT id,ticket_id,summary,trust,outcome,kind FROM results WHERE audience='leader' AND to_id=? AND acked_at IS NULL AND to_id=${leaderId} ORDER BY created_at`,
      a.id,
    ),
  );
  const unread = tickets.filter((t) => t.fetched_at == null).map((t) => t.id);
  // 읽음 표시는 atomic을 거치지 않는다: 깨움 배달을 일으키지 않고 seq도 올리지 않는다(P2).
  // 읽음 표시는 best-effort: 실패를 삼키고 응답은 그대로 돌려준다.
  if (unread.length) {
    try {
      await markFetchedStatement(e, unread, Date.now()).run();
    } catch {
      // 읽음 표시 실패는 삼킨다: inbox 응답을 막지 않는다.
    }
  }
  const work = tickets.length + results.length;
  const cursor = seq === undefined ? {} : { seq };
  return work
    ? { work, tickets: tickets.map(({ fetched_at: _, ...t }) => t), results, ...cursor }
    : { work: 0, ...cursor };
}
export async function getResult(e: Env, a: AgentRow, id: string) {
  const row = await stmt(
    e,
    `SELECT * FROM results WHERE id=? AND audience='leader' AND to_id=? AND to_id=${leaderId}`,
    id,
    a.id,
  ).first<ResultRow>();
  if (!row) throw new Fault(404, 'not_found');
  return row;
}
export async function getTicket(e: Env, a: AgentRow, id: string) {
  const t = await stmt(
    e,
    `SELECT * FROM tickets WHERE id=? AND (to_id=? OR from_id=? OR ?=${leaderId})`,
    id,
    a.id,
    a.id,
    a.id,
  ).first<TicketRow>();
  if (!t) throw new Fault(404, 'not_found');
  const results = await rows(
    stmt(e, 'SELECT id,outcome,summary,detail,trust FROM results WHERE ticket_id=?', id),
  );
  const messages = await rows<{ created_at: number }>(
    stmt(e, 'SELECT body,trust,created_at FROM messages WHERE thread_id=? ORDER BY created_at,rowid', t.thread_id),
  );
  const conversation = [...messages, ...(await ticketConversation(e, id))]
    .sort((a, b) => a.created_at - b.created_at);
  const waiting = t.status === 'open' ? t.waiting_question_id : null;
  const closing = await stmt(
    e,
    "SELECT audience,acked_at,outcome FROM results WHERE ticket_id=? AND kind IN ('closed','final')",
    id,
  ).first<{ audience: string; acked_at: number | null; outcome: string | null }>();
  const ask = waiting
    ? await stmt(e, 'SELECT ask_type FROM ticket_replies WHERE id=?', waiting).first<string>('ask_type')
    : null;
  return {
    id,
    ...cardView(t, closing, ask),
    thread_id: t.thread_id,
    status: waiting ? 'waiting_for_reply' : t.status,
    waiting_question_id: waiting,
    close_reason: t.close_reason,
    instruction: { title: t.title, body: t.body, trust: t.created_trust },
    results,
    messages: conversation,
  };
}
export async function ackResults(e: Env, a: AgentRow, ids: unknown) {
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) throw new Fault(400, 'invalid_ids');
  // 개수는 meta.changes가 아니라 돌려받은 행으로 센다: D1의 changes에는 seq 트리거가 쓴 행도 들어간다.
  const acked = await rows(
    stmt(
      e,
      `UPDATE results SET acked_at=? WHERE to_id=? AND to_id=${leaderId} AND acked_at IS NULL AND id IN (SELECT value FROM json_each(?)) RETURNING id`,
      Date.now(),
      a.id,
      JSON.stringify(ids),
    ),
  );
  return { acked: acked.length };
}
