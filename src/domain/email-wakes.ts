import { atomic, rows, stmt } from '../core/db';
import type { Env } from '../core/types';
import { activeHours, notPaused, readClock, type Clock } from './policy';

export async function deliverEmailWakes(e: Env, clock: Clock = Date.now) {
  const to = e.WAKE_EMAIL_TO ?? e.ALLOWED_HUMAN_EMAIL;
  if (!e.WAKE_EMAIL || !e.WAKE_EMAIL_FROM || !to) return;
  if ((await stmt(e, "SELECT value FROM settings WHERE key='global_pause'").first('value')) === '1') return;
  const quiet = await stmt(e, "SELECT value FROM settings WHERE key='quiet_hours'").first<string>('value');
  const agents = await rows<{ id: string; hours: string | null }>(
    stmt(
      e,
      `SELECT id,json_extract(policy,'$.active_hours') AS hours FROM agents
    WHERE enabled=1 AND json_extract(policy,'$.email_wake')=1 ORDER BY id`,
    ),
  );
  for (const agent of agents) {
    const t = readClock(clock);
    if (!activeHours(agent.hours ?? '09-23', t) || (quiet && activeHours(quiet, t))) continue;
    const nonce = crypto.randomUUID();
    const ready = "t.to_id=a.id AND t.status='open' AND t.waiting_question_id IS NULL";
    // 워커는 열린 티켓으로, 리더는 아직 ack 안 한 결과(사람 지시·워커 완료 보고)로 깨운다.
    // 부모 티켓만으로는 리더를 깨우지 않는다. 리더가 방금 배정한 일로 다시 깨는 루프를 막기 위해서다.
    const newest = `(CASE WHEN a.role='leader'
      THEN (SELECT max(r.rowid) FROM results r WHERE r.audience='leader' AND r.to_id=a.id AND r.acked_at IS NULL)
      ELSE (SELECT max(t.rowid) FROM tickets t WHERE ${ready}) END)`;
    // 답변으로 재개한 기존 티켓은 티켓 rowid가 그대로다. 답변의 별도 순번을 본다.
    const reply = `(CASE WHEN a.role='leader' THEN NULL
      ELSE (SELECT max(m.seq) FROM ticket_replies m JOIN tickets t ON t.id=m.ticket_id
      WHERE m.kind='answer' AND ${ready}) END)`;
    const acquired = await stmt(
      e,
      `INSERT INTO worker_email_wakes(agent_id,pending_seq,pending_reply_seq,sending_nonce,lease_until,last_sent_at,last_ticket_seq)
      SELECT a.id,${newest},${reply},?,?,0,0 FROM agents a
      WHERE a.id=? AND a.enabled=1 AND json_extract(a.policy,'$.email_wake')=1 AND ${notPaused} AND (${newest} IS NOT NULL OR ${reply} IS NOT NULL)
      ON CONFLICT(agent_id) DO UPDATE SET pending_seq=excluded.pending_seq,pending_reply_seq=excluded.pending_reply_seq,sending_nonce=excluded.sending_nonce,lease_until=excluded.lease_until
      WHERE (worker_email_wakes.lease_until IS NULL OR worker_email_wakes.lease_until<=?)
        AND worker_email_wakes.last_sent_at<=? AND (excluded.pending_seq>worker_email_wakes.last_ticket_seq OR excluded.pending_reply_seq>worker_email_wakes.last_reply_seq)`,
      nonce,
      t + 60000,
      agent.id,
      t,
      t - 5 * 60000,
    ).run();
    if (!acquired.meta.changes) continue;

    let status = 200;
    try {
      await e.WAKE_EMAIL.send({ from: e.WAKE_EMAIL_FROM, to, subject: 'Chute Wake', text: 'chute-wake' });
    } catch {
      status = 0;
    }
    const done = readClock(clock);
    const owns = 'agent_id=? AND sending_nonce=?';
    const advance =
      status === 200
        ? 'last_sent_at=?,last_ticket_seq=max(COALESCE(pending_seq,0),last_ticket_seq),last_reply_seq=max(COALESCE(pending_reply_seq,0),last_reply_seq),'
        : 'last_sent_at=?,';
    await atomic(e, [
      stmt(
        e,
        `INSERT INTO delivery_log(outbox,ref,attempt,channel,status,at)
        SELECT 'worker_email_wakes',agent_id,1,'email',?,? FROM worker_email_wakes WHERE ${owns}`,
        status,
        done,
        agent.id,
        nonce,
      ),
      stmt(
        e,
        `UPDATE worker_email_wakes SET ${advance}sending_nonce=NULL,lease_until=NULL WHERE ${owns}`,
        done,
        agent.id,
        nonce,
      ),
    ]);
  }
}
