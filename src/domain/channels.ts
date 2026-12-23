import { notPaused, readClock, type Clock } from './policy';
import { atomic, stmt, rows, isD1QuotaError } from '../core/db';
import type { Env, HumanChannel, HumanEvent } from '../core/types';
interface Delivery {
  id: string;
  thread_id: string | null;
  ref_id: string;
  event_key: string;
  kind: string;
  skip_channel: string | null;
  created_at: number;
}
let cached: string[] | undefined;
let nextAlert = 0;
export async function activeChannels(e: Env) {
  const value = await stmt(e, "SELECT value FROM settings WHERE key='human_channels'").first<string>('value');
  cached = JSON.parse(value ?? '[]') as string[];
  return cached;
}
export async function quotaAlert(e: Env, channels: HumanChannel[], now = Date.now()) {
  if (now < nextAlert) return;
  const prev = nextAlert;
  let sent = false;
  nextAlert = now + 3600000;
  for (const c of channels.filter((c) => (cached ?? (e.HUMAN_CHANNELS ?? '').split(',')).includes(c.id))) {
    try {
      await c.notifyHuman(
        {
          id: 'quota',
          threadId: null,
          text: 'chute D1 일일 한도에 도달했습니다.',
          notify: true,
          createdAt: now,
        },
        null,
      );
      sent = true;
    } catch {
      continue;
    }
  }
  if (!sent && nextAlert === now + 3600000) nextAlert = prev;
}
export const externalBinding = (e: Env, channel: string, external: string) =>
  stmt(
    e,
    'SELECT thread_id FROM channel_bindings WHERE channel_id=? AND external_thread_id=?',
    channel,
    external,
  ).first<string>('thread_id');
export async function forgetBindings(e: Env, channel: string, threads: string[]) {
  await stmt(
    e,
    // 아직 배달을 기다리는 알림이 있는 스레드는 연결을 남겨 둔다: 남은 보고가 원래 Slack 스레드로 가게 한다.
    `DELETE FROM channel_bindings WHERE channel_id=? AND thread_id IN (SELECT value FROM json_each(?)) AND NOT EXISTS(SELECT 1 FROM tickets WHERE tickets.thread_id=channel_bindings.thread_id)
    AND NOT EXISTS(SELECT 1 FROM channel_outbox o WHERE o.thread_id=channel_bindings.thread_id AND o.state IN ('pending','sending'))`,
    channel,
    JSON.stringify(threads),
  ).run();
}
export async function renderHumanChannelState(e: Env, row: Delivery): Promise<HumanEvent> {
  if (row.event_key.startsWith('wakefail:')) {
    const pending = await stmt(
      e,
      "SELECT count(*) AS n FROM results WHERE audience='leader' AND acked_at IS NULL",
    ).first<number>('n');
    return {
      id: row.id,
      threadId: null,
      text: '리더 깨움 배달 실패 · 미확인 결과 ' + pending + '건',
      notify: true,
      createdAt: row.created_at,
    };
  }
  const query = row.event_key.startsWith('msg:')
    ? stmt(e, 'SELECT body AS text, author_id AS author, NULL AS icon_url FROM messages WHERE id=?', row.ref_id)
    : stmt(
        e,
        `SELECT event.text,COALESCE(a.display_name,event.author) AS author,a.icon_url FROM (SELECT COALESCE(NULLIF(summary,''),outcome,kind) AS text,author_id AS author FROM results WHERE id=? UNION ALL
        SELECT title||' · '||status,from_id FROM tickets WHERE id=? UNION ALL SELECT body,author_id FROM messages WHERE id=?) event LEFT JOIN agents a ON a.id=event.author LIMIT 1`,
        row.ref_id,
        row.ref_id,
        row.ref_id,
      );
  const text = await query.first<{ text: string; author: string; icon_url: string | null }>();
  return {
    id: row.id,
    threadId: row.thread_id,
    text: text?.text ?? row.event_key,
    author: text?.author,
    iconUrl: text?.icon_url ?? undefined,
    notify: row.kind === 'notify',
    createdAt: row.created_at,
  };
}
async function deliver(e: Env, c: HumanChannel, event: HumanEvent, clock: Clock) {
  if (
    await stmt(e, 'SELECT 1 FROM channel_receipts WHERE event_id=? AND channel_id=?', event.id, c.id).first()
  )
    return;
  const send = event.notify ? c.notifyHuman.bind(c) : c.postUpdate.bind(c);
  const thread = event.threadId;
  if (!thread) await send(event, null);
  else {
    let root = await stmt(
      e,
      'SELECT external_thread_id FROM channel_bindings WHERE channel_id=? AND thread_id=?',
      c.id,
      thread,
    ).first<string>('external_thread_id');
    if (root) await send(event, root);
    else {
      const nonce = crypto.randomUUID();
      const now = readClock(clock);
      const lock = await stmt(
        e,
        `INSERT INTO channel_root_leases VALUES(?,?,?,?) ON CONFLICT(channel_id,thread_id) DO UPDATE SET nonce=excluded.nonce,lease_until=excluded.lease_until WHERE channel_root_leases.lease_until<=?`,
        c.id,
        thread,
        nonce,
        now + 60000,
        now,
      ).run();
      if (!lock.meta.changes) throw new Error('root_busy');
      const oldest = await stmt(
        e,
        'SELECT min(created_at) AS earliest FROM tickets WHERE thread_id=?',
        thread,
      ).first<number>('earliest');
      root = await c.findRoot(thread, oldest ?? event.createdAt);
      if (root) await send(event, root);
      if (!root) root = await send(event, null);
      await atomic(e, [
        stmt(
          e,
          'INSERT OR IGNORE INTO channel_bindings SELECT thread_id,channel_id,? FROM channel_root_leases WHERE nonce=?',
          root,
          nonce,
        ),
        stmt(e, 'DELETE FROM channel_root_leases WHERE nonce=?', nonce),
      ]);
    }
  }
  await stmt(e, 'INSERT OR IGNORE INTO channel_receipts VALUES(?,?)', event.id, c.id).run();
}
export async function deliverChannels(e: Env, channels: HumanChannel[], clock: Clock = Date.now) {
  if ((await stmt(e, "SELECT value FROM settings WHERE key='global_pause'").first('value')) === '1') return;
  const active = await activeChannels(e);
  const now = readClock(clock);
  const due = "((state='pending' AND next_try_at<=?) OR (state='sending' AND lease_until<=?))";
  for (const row of await rows<Delivery>(
    stmt(e, `SELECT * FROM channel_outbox WHERE ${due} ORDER BY created_at,rowid LIMIT 50`, now, now),
  )) {
    const t = readClock(clock);
    const nonce = crypto.randomUUID();
    if (
      !(
        await stmt(
          e,
          `UPDATE channel_outbox SET state='sending',lease_nonce=?,lease_until=?,attempts=attempts+1 WHERE id=? AND ${due} AND ${notPaused} AND NOT EXISTS(SELECT 1 FROM channel_outbox other WHERE other.thread_id=channel_outbox.thread_id AND other.id!=channel_outbox.id AND other.state='sending' AND other.lease_until>?)`,
          nonce,
          t + 60000,
          row.id,
          t,
          t,
          t,
        ).run()
      ).meta.changes
    )
      continue;
    try {
      const event = await renderHumanChannelState(e, row);
      const targets = channels.filter((c) => active.includes(c.id) && c.id !== row.skip_channel);
      for (const c of targets) await deliver(e, c, event, clock);
      const delivered = "id=? AND state='delivered' AND lease_nonce=?";
      const ops = [
        stmt(
          e,
          "UPDATE channel_outbox SET state='delivered',lease_until=NULL WHERE id=? AND state='sending' AND lease_nonce=?",
          row.id,
          nonce,
        ),
      ];
      if (targets.length)
        ops.push(
          stmt(
            e,
            `UPDATE wake_events SET state='fallback_sent' WHERE batch_id=? AND state='failed' AND ? LIKE 'wakefail:%'
          AND EXISTS(SELECT 1 FROM channel_outbox WHERE ${delivered})`,
            row.ref_id,
            row.event_key,
            row.id,
            nonce,
          ),
          stmt(
            e,
            `INSERT INTO delivery_log(outbox,ref,attempt,channel,status,at)
          SELECT 'channel_outbox',id,attempts,'human',200,? FROM channel_outbox WHERE ${delivered}`,
            readClock(clock),
            row.id,
            nonce,
          ),
        );
      await atomic(e, ops);
    } catch (err) {
      const done = readClock(clock);
      if (isD1QuotaError(err)) throw err;
      await atomic(e, [
        stmt(
          e,
          `UPDATE channel_outbox SET state=CASE WHEN attempts>=4 THEN 'failed' ELSE 'pending' END,next_try_at=?,lease_until=NULL
          WHERE id=? AND state='sending' AND lease_nonce=?`,
          done + 60000,
          row.id,
          nonce,
        ),
        stmt(
          e,
          `INSERT INTO delivery_log(outbox,ref,attempt,channel,status,at)
          SELECT 'channel_outbox',id,attempts,'human',0,? FROM channel_outbox
          WHERE id=? AND lease_nonce=? AND state IN ('pending','failed')`,
          done,
          row.id,
          nonce,
        ),
      ]);
      if (/D1/i.test(String(err))) throw err;
    }
  }
}
