import { deliverEmailWakes } from './email-wakes';
import { readClock, type Clock } from './policy';
import { reclaimExpiredLeasesStatement } from './transition';
import { atomic, rows, stmt } from '../core/db';
import type { Env, HumanChannel } from '../core/types';
import { deliverChannels } from './channels';
import { deliverWakes } from './wakes';
import { transition } from './transition';
export async function sweep(e: Env, channels: HumanChannel[], now = Date.now()) {
  const ttl =
    Number((await stmt(e, "SELECT value FROM settings WHERE key='ttl_days'").first('value')) ?? 14) *
    86400000;
  const cutoff = now - ttl;
  const expiredRoots = `SELECT p.id FROM tickets p WHERE p.parent_id IS NULL AND p.expires_at<=? AND NOT EXISTS
    (SELECT 1 FROM tickets c WHERE c.parent_id=p.id AND (c.expires_at IS NULL OR c.expires_at>?))`;
  const ids = `SELECT t.id FROM tickets t WHERE COALESCE(t.parent_id,t.id) IN (${expiredRoots})`;
  const results = `SELECT id FROM results WHERE ticket_id IN (${ids}) OR (ticket_id IS NULL AND COALESCE(acked_at,created_at)<=?)`;
  const empty = `SELECT thread_id FROM messages WHERE NOT EXISTS(SELECT 1 FROM tickets t WHERE t.thread_id=messages.thread_id AND t.id NOT IN (${ids}))`;
  const out = `SELECT id FROM channel_outbox WHERE ref_id IN (${ids}) OR ref_id IN (${results}) OR (thread_id IN (${empty}) AND NOT EXISTS(SELECT 1 FROM results kept WHERE kept.id=channel_outbox.ref_id AND kept.id NOT IN (${results}))) OR event_key IN (SELECT 'msg:'||id FROM messages WHERE thread_id IN (${empty})) OR ((thread_id IS NULL OR event_key LIKE 'wakefail:%') AND created_at<=? AND NOT EXISTS(SELECT 1 FROM results r WHERE r.id=channel_outbox.ref_id) AND NOT EXISTS(SELECT 1 FROM tickets t WHERE t.id=channel_outbox.ref_id) AND NOT EXISTS(SELECT 1 FROM messages m WHERE m.id=channel_outbox.ref_id))`;
  // SQLite can reuse ticket rowids once sweep removes the highest rows.
  const highestTicket = '(SELECT COALESCE(max(rowid),0) FROM tickets)';
  // out의 자리표시 순서: ids, results, empty, results(남는 결과 제외), empty(메시지), cutoff
  const args = [now, now, now, now, cutoff, now, now, now, now, cutoff, now, now, cutoff],
    rargs = [now, now, cutoff];
  await atomic(e, [
    stmt(
      e,
      `DELETE FROM delivery_log WHERE (outbox='channel_outbox' AND ref IN (${out})) OR (outbox='wake_events' AND ref IN (SELECT id FROM wake_events WHERE result_id IN (${results})))`,
      ...args,
      ...rargs,
    ),
    stmt(e, "DELETE FROM delivery_log WHERE outbox='worker_email_wakes' AND at<=?", cutoff),
    stmt(e, `DELETE FROM channel_outbox WHERE id IN (${out})`, ...args),
    stmt(e, `DELETE FROM wake_events WHERE result_id IN (${results})`, ...rargs),
    stmt(e, `DELETE FROM results WHERE id IN (${results})`, ...rargs),
    stmt(e, `DELETE FROM tickets WHERE parent_id IN (${expiredRoots})`, now, now),
    stmt(e, `DELETE FROM tickets WHERE id IN (${expiredRoots})`, now, now),
    stmt(e, `UPDATE worker_email_wakes SET last_ticket_seq=min(last_ticket_seq,${highestTicket}),
      pending_seq=min(pending_seq,${highestTicket})
      WHERE last_ticket_seq>${highestTicket} OR pending_seq>${highestTicket}`),
    stmt(
      e,
      'DELETE FROM messages WHERE NOT EXISTS(SELECT 1 FROM tickets t WHERE t.thread_id=messages.thread_id)',
    ),
    stmt(e, 'DELETE FROM inbound_events WHERE created_at<=?', cutoff),
    stmt(
      e,
      'DELETE FROM channel_root_leases WHERE lease_until<=? AND NOT EXISTS(SELECT 1 FROM tickets WHERE tickets.thread_id=channel_root_leases.thread_id)',
      now,
    ),
    stmt(
      e,
      `DELETE FROM oauth_refresh_tokens WHERE (expires_at<=? OR revoked_at IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM oauth_refresh_tokens active WHERE active.family_id=oauth_refresh_tokens.family_id
      AND active.used_at IS NULL AND active.revoked_at IS NULL AND active.expires_at>?)`,
      now,
      now,
    ),
    stmt(e, 'DELETE FROM oauth_codes WHERE expires_at<=?', now),
    stmt(e, 'DELETE FROM oauth_tokens WHERE expires_at<=? OR revoked_at IS NOT NULL', now),
    stmt(
      e,
      `DELETE FROM oauth_clients WHERE created_at<=?
      AND NOT EXISTS(SELECT 1 FROM oauth_codes WHERE client_id=oauth_clients.client_id)
      AND NOT EXISTS(SELECT 1 FROM oauth_tokens WHERE client_id=oauth_clients.client_id)
      AND NOT EXISTS(SELECT 1 FROM oauth_refresh_tokens WHERE client_id=oauth_clients.client_id)`,
      now - 86400000,
    ),
  ]);
  const threads = await rows<{ thread_id: string }>(
    stmt(
      e,
      'SELECT DISTINCT thread_id FROM channel_bindings WHERE NOT EXISTS(SELECT 1 FROM tickets WHERE tickets.thread_id=channel_bindings.thread_id)',
    ),
  );
  for (const c of channels) await c.forgetThreads(threads.map((t) => t.thread_id));
}
export async function cron(e: Env, channels: HumanChannel[], clock: Clock = Date.now) {
  const now = readClock(clock);
  await reclaimExpiredLeasesStatement(e, now).run();
  for (const t of await rows<{ id: string }>(
    stmt(e, "SELECT id FROM tickets WHERE status IN ('open','claimed') AND waiting_question_id IS NULL AND deadline_at<=? LIMIT 50", now),
  )) {
    try {
      await transition(e, 'system', 'timeout', { id: t.id });
    } catch (err) {
      if (!(err instanceof Error && ['closed', 'parent_closed', 'not_found'].includes(err.message)))
        throw err;
    }
  }
  await stmt(e, "UPDATE subscriptions SET state='expired' WHERE state='active' AND expires_at<=?", now).run();
  await deliverWakes(e, clock);
  await deliverChannels(e, channels, clock);
  await deliverEmailWakes(e, clock);
  const day = String(Math.floor(now / 86400000));
  const last = await stmt(e, "SELECT value FROM settings WHERE key='last_sweep_day'").first('value');
  if (last !== day) {
    await sweep(e, channels, now);
    await stmt(
      e,
      "INSERT INTO settings VALUES ('last_sweep_day',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      day,
    ).run();
  }
}
