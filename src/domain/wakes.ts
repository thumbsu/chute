import { activeHours, maxPerHour, notPaused, readClock, type Clock } from './policy';
import { atomic, stmt, rows } from '../core/db';
import {
  base64,
  sha256Hex,
  randomToken,
  encryptSecret,
  decryptSecret,
  signStandardWebhook,
} from '../core/crypto';
import { bytesPrefix } from '../core/body';
import { callbackAddress, fetchNoRedirect } from '../core/ssrf';
import { serializeWake } from '../core/summary';
import { required, Fault, type Env, type AgentRow, type Input, type WakeEventRow } from '../core/types';
import { leaderId } from './results';
export async function subscribe(e: Env, a: AgentRow, p: Input) {
  const url = callbackAddress(p.callbackUrl ?? p.url);
  if (!url || !e.SUBSCRIPTION_ENC_KEY) throw new Fault(400, 'invalid_subscription');
  if (a.role !== 'leader' || a.transport !== 'mcp_events') throw new Fault(403, 'forbidden');
  const challenge = randomToken(),
    secret = 'whsec_' + base64(crypto.getRandomValues(new Uint8Array(32))),
    id = crypto.randomUUID(),
    now = Date.now();
  const r = await fetchNoRedirect(url.href, {
    method: 'POST',
    body: JSON.stringify({ type: 'verification', challenge }),
    headers: { 'Content-Type': 'application/json' },
  });
  const { bytes, truncated } = await bytesPrefix(r, 4096);
  const answer = new TextDecoder().decode(bytes);
  if (
    !r.ok ||
    truncated ||
    (answer !== challenge && (!answer.startsWith('{') || JSON.parse(answer).challenge !== challenge))
  )
    throw new Fault(400, 'verification_failed');
  const ttl = p.ttlMs ?? 3600000;
  if (typeof ttl !== 'number' || !Number.isSafeInteger(ttl) || ttl < 1000)
    throw new Fault(400, 'invalid_ttl');
  const expires = now + Math.min(ttl, 86400000);
  const [, created] = await atomic(e, [
    stmt(
      e,
      `UPDATE subscriptions SET state='revoked' WHERE agent_id=? AND agent_id=${leaderId} AND state='active'`,
      a.id,
    ),
    stmt(
      e,
      `INSERT INTO subscriptions SELECT ?,id,'chute.wake',?,?,'active',? FROM agents WHERE role='leader' AND enabled=1 AND id=?`,
      id,
      url.href,
      await encryptSecret(e.SUBSCRIPTION_ENC_KEY, secret),
      expires,
      a.id,
    ),
  ]);
  if (!created.meta.changes) throw new Fault(403, 'forbidden');
  return {
    subscriptionId: id,
    signingSecret: secret,
    expiresAt: new Date(expires).toISOString(),
    refreshBefore: new Date(now + (expires - now) * 0.8).toISOString(),
  };
}
export async function unsubscribe(e: Env, a: AgentRow, p: Input) {
  return {
    cleared: Boolean(
      (
        await stmt(
          e,
          `UPDATE subscriptions SET state='revoked' WHERE id=? AND agent_id=? AND agent_id=${leaderId} AND state='active'`,
          required(p.subscriptionId, 'subscriptionId'),
          a.id,
        ).run()
      ).meta.changes,
    ),
  };
}
export async function deliverWakes(e: Env, clock: Clock = Date.now) {
  const now = readClock(clock);
  if ((await stmt(e, "SELECT value FROM settings WHERE key='global_pause'").first('value')) === '1') return;
  const sub = await stmt(
    e,
    `SELECT s.*,a.policy FROM subscriptions s JOIN agents a ON a.id=s.agent_id WHERE a.role='leader' AND a.enabled=1 AND s.state='active' AND s.expires_at>?`,
    now,
  ).first<{ id: string; agent_id: string; policy: string; secret_enc: string; callback_url: string }>();
  const due = "((state='pending' AND next_try_at<=?) OR (state='sending' AND lease_until<=?))";
  if (!sub) {
    const t = readClock(clock);
    const hasActiveSub =
      "EXISTS(SELECT 1 FROM subscriptions s JOIN agents a ON a.id=s.agent_id WHERE a.role='leader' AND a.enabled=1 AND s.state='active' AND s.expires_at>?)";
    const isWebhookLeader =
      "EXISTS(SELECT 1 FROM agents WHERE role='leader' AND enabled=1 AND transport='mcp_events')";
    const batch = crypto.randomUUID();
    await atomic(e, [
      stmt(
        e,
        `UPDATE wake_events SET state='failed',batch_id=? WHERE ${due} AND ${notPaused} AND ${isWebhookLeader} AND NOT ${hasActiveSub}`,
        batch,
        t,
        t,
        t,
      ),
      stmt(
        e,
        `INSERT INTO channel_outbox(id,event_key,kind,ref_id,state,next_try_at,created_at)
        SELECT ?,?,'notify',?,'pending',?,? WHERE EXISTS(SELECT 1 FROM wake_events WHERE batch_id=? AND state='failed')`,
        crypto.randomUUID(),
        'wakefail:' + batch,
        batch,
        t,
        t,
        batch,
      ),
      stmt(
        e,
        `UPDATE wake_events SET state='skipped' WHERE ${due} AND ${notPaused} AND NOT ${isWebhookLeader} AND NOT ${hasActiveSub}`,
        t,
        t,
        t,
      ),
    ]);
    return;
  }
  const policy = JSON.parse(sub.policy);
  const limit = maxPerHour(sub.policy);
  const quiet = await stmt(e, "SELECT value FROM settings WHERE key='quiet_hours'").first<string>('value');
  const restricted = !activeHours(policy.active_hours, now) || Boolean(quiet && activeHours(quiet, now));
  if (restricted) {
    await stmt(
      e,
      `UPDATE wake_events SET state='pending',lease_until=NULL,next_try_at=? WHERE ${due} AND reason!='human'`,
      now + 60000,
      now,
      now,
    ).run();
  }
  const eligible = due + (restricted ? " AND reason='human'" : '');
  const event = await stmt(
    e,
    `SELECT * FROM wake_events WHERE ${eligible} ORDER BY created_at LIMIT 1`,
    now,
    now,
  ).first<WakeEventRow & { reason: string }>();
  if (!event) return;
  // Group new events by quiet-hours eligibility so a retry can keep its original body.
  const items = await rows<{ id: string }>(
    stmt(
      e,
      `SELECT id FROM wake_events WHERE ${eligible} AND batch_id IS ?
        AND (batch_id IS NOT NULL OR (reason='human')=?) ORDER BY created_at,id LIMIT 100`,
      now,
      now,
      event.batch_id,
      Number(event.reason === 'human'),
    ),
  );
  if (!items.length) return;
  const batch =
    event.batch_id ??
    (await sha256Hex(
      items
        .map((i) => i.id)
        .sort()
        .join(','),
    ));
  const body =
    event.batch_body ??
    serializeWake(
      batch,
      await rows<Record<string, unknown>>(
        stmt(
          e,
          `SELECT r.id,r.ticket_id,r.kind,r.trust,r.author_id,r.summary,t.title,t.created_trust AS title_trust FROM results r LEFT JOIN tickets t ON r.ticket_id=t.id WHERE r.audience='leader' AND r.acked_at IS NULL AND r.to_id=? ORDER BY r.created_at,r.id LIMIT 20`,
          sub.agent_id,
        ),
      ),
      items.map((i) => i.id),
      Number(
        await stmt(
          e,
          "SELECT count(*) AS n FROM results WHERE audience='leader' AND acked_at IS NULL AND to_id=?",
          sub.agent_id,
        ).first('n'),
      ),
    );
  const ids = JSON.stringify(items.map((i) => i.id));
  const t = readClock(clock);
  const acquired = await stmt(
    e,
    `UPDATE wake_events SET state='sending',attempts=attempts+1,batch_id=?,batch_body=?,delivered_to=?,lease_until=?
    WHERE id IN (SELECT value FROM json_each(?)) AND batch_id IS ? AND ${due} AND ${notPaused} AND EXISTS(SELECT 1 FROM subscriptions WHERE id=? AND state='active' AND agent_id=${leaderId} AND expires_at>?)
    AND (SELECT count(*) FROM wake_events w WHERE w.id IN (SELECT value FROM json_each(?)) AND w.batch_id IS ? AND ${due})=?
    AND (? IS NULL OR (SELECT count(DISTINCT batch_id) FROM wake_events WHERE delivered_to=? AND batch_id!=?
      AND ((state='sending' AND lease_until>?) OR (state='delivered' AND next_try_at>?))) < ?)`,
    batch,
    body,
    sub.agent_id,
    t + 60000,
    ids,
    event.batch_id,
    t,
    t,
    sub.id,
    t,
    ids,
    event.batch_id,
    t,
    t,
    items.length,
    limit,
    sub.agent_id,
    batch,
    t,
    t - 3600000,
    limit,
  ).run();
  if (!acquired.meta.changes) return;
  const ts = String(Math.floor(t / 1000)),
    attempt = event.attempts + 1;
  let status = 0;
  try {
    const secret = await decryptSecret(required(e.SUBSCRIPTION_ENC_KEY, 'encryption_key'), sub.secret_enc);
    const response = await fetchNoRedirect(sub.callback_url, {
      method: 'POST',
      body,
      headers: {
        'content-type': 'application/json',
        'webhook-id': batch,
        'webhook-timestamp': ts,
        'webhook-signature': await signStandardWebhook(secret, batch, ts, body),
      },
    });
    status = response.status;
  } catch {
    status = 0;
  }
  const state =
    status >= 200 && status < 300
      ? 'delivered'
      : attempt >= 4 || [410, 413].includes(status)
        ? 'failed'
        : 'pending';
  const owns = "EXISTS(SELECT 1 FROM wake_events WHERE batch_id=? AND state='sending' AND attempts=?)";
  const ops = [
    stmt(
      e,
      `INSERT INTO delivery_log(outbox,ref,attempt,channel,status,at) SELECT 'wake_events',id,?,'webhook',?,? FROM wake_events WHERE batch_id=? AND state='sending' AND attempts=?`,
      attempt,
      status,
      now,
      batch,
      attempt,
    ),
  ];
  if (status === 410)
    ops.push(stmt(e, `UPDATE subscriptions SET state='revoked' WHERE id=? AND ${owns}`, sub.id, batch, attempt));
  if (state === 'failed')
    ops.push(
      stmt(
        e,
        `INSERT OR IGNORE INTO channel_outbox(id,event_key,kind,ref_id,state,next_try_at,created_at) SELECT ?,?,'notify',?,'pending',?,? WHERE ${owns}`,
        crypto.randomUUID(),
        'wakefail:' + batch,
        batch,
        now,
        now,
        batch,
        attempt,
      ),
    );
  ops.push(
    stmt(
      e,
      "UPDATE wake_events SET state=?,lease_until=NULL,next_try_at=? WHERE batch_id=? AND state='sending' AND attempts=?",
      state,
      state === 'pending' ? now + 60000 * ([1, 3, 8][attempt - 1] ?? 8) : now,
      batch,
      attempt,
    ),
  );
  await atomic(e, ops);
}
