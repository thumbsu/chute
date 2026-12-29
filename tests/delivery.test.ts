import { deliverEmailWakes } from '../src/domain/email-wakes';
import { cron, sweep } from '../src/domain/cron';
import { humanHeaders } from './helpers/access';
import { it, expect, vi, afterEach } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { world } from './helpers/world';
import { activeChannels, deliverChannels, quotaAlert } from '../src/domain/channels';
import { deliverWakes, subscribe, unsubscribe } from '../src/domain/wakes';
import { transition } from '../src/domain/transition';
import { dispatch, createHumanTask, addHumanMessage } from '../src/domain/tickets';
import { submitReport } from '../src/domain/results';
import { hmacSha256, hex, signStandardWebhook } from '../src/core/crypto';
import { slack } from '../src/adapters/human/slack';
import { inbound } from '../src/domain/inbound';
import { admin } from '../src/domain/human';
import { hasCommittedChanges, isD1QuotaError } from '../src/core/db';
afterEach(() => vi.unstubAllGlobals());
it('깨움 재시도는 본문과 ID를 고정하고 네 번째 실패 후 사람에게 알린다', async () => {
  const w = await world('mcp_events'),
    a = w.agent('muse');
  const sent: { body: string; headers: Record<string, string> }[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    expect(init.redirect).toBe('manual');
    const body = String(init.body),
      data = JSON.parse(body);
    if (data.type === 'verification') return Response.json({ challenge: data.challenge });
    sent.push({ body, headers: Object.fromEntries(new Headers(init.headers)) });
    return new Response(null, { status: 503 });
  });
  const sub = await subscribe(w.e, a, { callbackUrl: 'https://wake.example/cb', ttlMs: 86400000 });
  await expect(unsubscribe(w.e, a, {})).rejects.toThrow('subscriptionId');
  await submitReport(w.e, w.agent('dot'), { summary: '첫 보고', idempotencyKey: '1' });
  const start = Date.now() + 1;
  await deliverWakes(w.e, start);
  await submitReport(w.e, w.agent('dot'), { summary: '다음 보고', idempotencyKey: '2' });
  for (const min of [1, 4, 12]) await deliverWakes(w.e, start + min * 60000 + 5);
  expect(sent).toHaveLength(4);
  expect(new Set(sent.map((x) => x.body)).size).toBe(1);
  const id = sent[0].headers['webhook-id'];
  for (const { headers, body } of sent) {
    expect(headers['webhook-id']).toBe(id);
    expect(headers['webhook-signature']).toBe(
      await signStandardWebhook(sub.signingSecret, id, headers['webhook-timestamp'], body),
    );
  }
  expect(w.count('channel_outbox', "event_key LIKE 'wakefail:%'")).toBe(1);
});
async function slackWorld() {
  const w = await world(),
    e = Object.assign(w.e, {
      SLACK_SIGNING_SECRET: 'fixture',
      SLACK_BOT_TOKEN: 'fixture',
      ALLOWED_TEAM_ID: 'T',
      ALLOWED_CHANNEL_ID: 'C',
      ALLOWED_USER_ID: 'U',
    });
  const c = { ...slack(e, async () => {}), explainNoop: vi.fn(async () => {}) };
  await admin(e, 'channels', { channels: ['slack'] });
  async function signed(data: Record<string, unknown>, form = false) {
    const ts = String(Math.floor(Date.now() / 1000)),
      raw = form ? new URLSearchParams(data as Record<string, string>).toString() : JSON.stringify(data);
    const enc = new TextEncoder(),
      sig = hex(await hmacSha256(enc.encode(e.SLACK_SIGNING_SECRET), enc.encode('v0:' + ts + ':' + raw)));
    return new Request('https://chute.example/webhooks/slack', {
      method: 'POST',
      body: raw,
      headers: {
        'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json',
        'X-Slack-Signature': 'v0=' + sig,
        'X-Slack-Request-Timestamp': ts,
      },
    });
  }
  const event = (key: string, text: string, thread?: string, user = 'U') =>
    signed({
      team_id: 'T',
      event_id: key,
      event: { type: 'message', user, channel: 'C', ts: '100.1', thread_ts: thread, text },
    });
  const slash = (text: string, key: string) =>
    signed({ team_id: 'T', user_id: 'U', channel_id: 'C', command: '/chute', trigger_id: key, text }, true);
  return { ...w, c, e, event, signed, slash };
}
it('Slack 메시지 배달은 302를 따르지 않고 배달 오류를 반환한다', async () => {
  const { c } = await slackWorld();
  const fetch = vi.fn(async () => Response.redirect('https://other.example/', 302));
  vi.stubGlobal('fetch', fetch);
  const event = { id: 'update', threadId: null, text: '보고', notify: false, createdAt: Date.now() };
  await expect(c.postUpdate(event, null)).rejects.toThrow(/^slack_delivery_failed$/);
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    'https://slack.com/api/chat.postMessage',
    expect.objectContaining({ redirect: 'manual' }),
  );
});
it('Slack 챌린지와 허용 목록, 바인딩 미도착 후 재전송, 같은 이벤트의 단일 종료', async () => {
  const w = await slackWorld(),
    handle = async (req: Promise<Request>) => inbound(await req, w.e, w.c);
  expect(await (await handle(w.signed({ type: 'url_verification', challenge: 'answer' }))).text()).toBe(
    'answer',
  );
  await handle(w.event('bad', 'ignored', undefined, 'other'));
  expect(w.count('tickets')).toBe(0);
  await expect(handle(w.event('close', '!close', '100.1'))).rejects.toThrow('binding_missing');
  expect(w.count('inbound_events')).toBe(0);
  await Promise.all([handle(w.event('root', '원문')), handle(w.event('root', '원문'))]);
  expect(w.count('channel_bindings')).toBe(1);
  await Promise.all([
    handle(w.event('close', '!close', '100.1')),
    handle(w.event('close', '!close', '100.1')),
  ]);
  expect(w.count('results', "kind='closed' AND trust='human_direct'")).toBe(1);
  expect(w.count('tickets', "status='done'")).toBe(1);
});
it('Slack 관리 trigger 재전송은 pause·token을 재적용하지 않고 자격 없는 승격은 noop으로 보존한다', async () => {
  const w = await slackWorld(),
    run = async (text: string, key: string) => inbound(await w.slash(text, key), w.e, w.c);
  w.sqlite.prepare("DELETE FROM settings WHERE key='global_pause'").run();
  await run('pause', 'p');
  await admin(w.e, 'resume', {});
  await run('pause', 'p');
  expect(w.sqlite.prepare("SELECT value FROM settings WHERE key='global_pause'").get()?.value).toBe('0');
  const one = await (await run('token dot', 't')).text();
  expect(one).toContain('ephemeral');
  expect(one).toContain('token');
  expect(await (await run('token dot', 't')).text()).not.toContain('token');
  await run('leader dot', 'x');
  await admin(w.e, 'eligible', { id: 'dot', leader_eligible: 1 });
  await run('leader dot', 'x');
  expect(w.agent('muse').role).toBe('leader');
});
it('Slack add는 이름이 겹치면 noop이고 에이전트를 만들지 않으며 겹치지 않으면 토큰을 낸다', async () => {
  const w = await slackWorld(),
    run = async (text: string, key: string) => inbound(await w.slash(text, key), w.e, w.c);
  await admin(w.e, 'profile', { id: 'dot', display_name: 'hachi' });
  const outcome = (key: string) =>
    w.sqlite.prepare("SELECT outcome FROM inbound_events WHERE source='slack_slash' AND event_id=?").get(key)?.outcome;
  const before = w.count('agents');
  await run('add hachi rest', 'a1');
  await run('add hachi rest', 'a1');
  expect(outcome('a1')).toBe('noop');
  expect(w.count('agents')).toBe(before);
  const ok = await (await run('add fresh rest', 'a2')).text();
  expect(outcome('a2')).toBe('applied');
  expect(ok).toContain('token');
  expect(w.count('agents')).toBe(before + 1);
});
it('루트 응답 유실 후 두 번째 history 페이지에서 바인딩을 복구한다', async () => {
  const w = await slackWorld();
  const task = await createHumanTask(w.e, { title: '외부 시작', idempotencyKey: 'k' }, 'cli');
  let roots = 0,
    replies = 0,
    existing = false;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const p = JSON.parse(String(init.body));
    if (url.endsWith('auth.test')) return Response.json({ ok: true, bot_id: 'B' });
    if (url.endsWith('conversations.history')) {
      if (!existing) return Response.json({ ok: true, messages: [] });
      if (!p.cursor)
        return Response.json({ ok: true, messages: [], response_metadata: { next_cursor: 'two' } });
      return Response.json({
        ok: true,
        messages: [
          {
            ts: '99',
            bot_id: 'B',
            metadata: { event_type: 'chute_thread', event_payload: { thread: task.id } },
          },
        ],
      });
    }
    if (!p.thread_ts) {
      roots++;
      existing = true;
      throw new Error('lost response');
    }
    replies++;
    return Response.json({ ok: true, ts: '100' });
  });
  const now = Date.now() + 1;
  await deliverChannels(w.e, [w.c], now);
  await deliverChannels(w.e, [w.c], now + 61000);
  expect({ roots, replies }).toEqual({ roots: 1, replies: 1 });
  expect(w.count('channel_bindings', "external_thread_id='C:99'")).toBe(1);
});
it('D1 한도 알림은 캐시한 채널에 직접 한 번 전송한다', async () => {
  const w = await slackWorld(),
    notifyHuman = vi.fn(async () => 'C:1');
  await activeChannels(w.e);
  expect(isD1QuotaError(new Error('D1_ERROR: daily write limit exceeded'))).toBe(true);
  const c = { ...w.c, notifyHuman };
  await quotaAlert(w.e, [c]);
  await quotaAlert(w.e, [c]);
  expect(notifyHuman).toHaveBeenCalledTimes(1);
  expect(w.count('channel_outbox')).toBe(0);
});
it('사람 어댑터는 D1 및 db 모듈에 의존하지 않는다', () => {
  for (const name of readdirSync('src/adapters', { recursive: true }).filter((n) =>
    String(n).endsWith('.ts'),
  )) {
    expect(readFileSync('src/adapters/' + name, 'utf8')).not.toMatch(
      /from\s+['"][^'"]*\/db['"]|\bD1(?:Database|PreparedStatement)\b|\.DB\b/,
    );
  }
});
it('Slack 미결 두 건에서 생략된 취소는 영구 noop이고 다른 스레드 ID도 보호된다', async () => {
  const w = await slackWorld(),
    handle = async (req: Promise<Request>) => inbound(await req, w.e, w.c);
  await handle(w.event('a', '원문'));
  await handle(w.event('b', '@dot 검토', '100.1'));
  await handle(w.event('c', '!cancel', '100.1'));
  expect(w.count('inbound_events', "outcome='noop' AND ticket_id IS NULL")).toBe(1);
  const child = w.sqlite.prepare("SELECT id FROM tickets WHERE to_id='dot'").get()!;
  await handle(w.event('d', '!cancel ' + child.id, '100.1'));
  await handle(w.event('c', '!cancel', '100.1'));
  const other = await createHumanTask(w.e, { title: '다른 스레드', idempotencyKey: 'other' }, 'cli');
  await handle(w.event('e', '!close ' + other.id, '100.1'));
  expect(w.count('tickets', "status='open'")).toBe(2);
});
it('Slack 봇·다른 팀·다른 채널·허용 밖 슬래시 사용자와 서명 위조를 차단한다', async () => {
  const w = await slackWorld(),
    event = { type: 'message', user: 'U', channel: 'C', text: '작업', ts: '1' };
  const payload = { team_id: 'T', event_id: 'k', event };
  for (const p of [
    { ...payload, team_id: 'other' },
    { ...payload, event: { ...event, channel: 'other' } },
    { ...payload, event: { ...event, bot_id: 'B' } },
  ]) {
    await inbound(await w.signed(p), w.e, w.c);
  }
  await inbound(
    await w.signed(
      { team_id: 'T', channel_id: 'C', user_id: 'other', command: '/chute', text: 'pause', trigger_id: 't' },
      true,
    ),
    w.e,
    w.c,
  );
  const bad = await w.signed(payload);
  bad.headers.set('X-Slack-Signature', 'invalid');
  await expect(inbound(bad, w.e, w.c)).rejects.toThrow('invalid_signature');
  expect(w.count('tickets') + w.count('inbound_events')).toBe(0);
});
it('D1 한도 발생 요청이 outbox를 거치지 않고 캐시된 Slack 채널에 알린다', async () => {
  const w = await slackWorld();
  vi.useFakeTimers({ now: Date.now() + 86400000 });
  try {
    await activeChannels(w.e);
    const fetch = vi.fn(async () => Response.json({ ok: true, ts: '1' }));
    vi.stubGlobal('fetch', fetch);
    vi.spyOn(w.e.DB, 'prepare').mockImplementation(() => {
      throw new Error('D1_ERROR: daily read limit exceeded');
    });
    for (let i = 0; i < 2; i++) expect((await w.request('/api/agent/inbox', w.lead.token)).status).toBe(500);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(w.count('channel_outbox')).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
it('밤에는 일반 보고를 미루고 사람 지시는 일시정지가 풀리면 보낸다', async () => {
  const w = await world('mcp_events'),
    start = Date.UTC(2030, 0, 1, 17);
  vi.useFakeTimers({ now: start });
  try {
    w.sqlite.exec(`UPDATE agents SET policy='{"active_hours":"08-23"}' WHERE id='muse'`);
    let sent = 0;
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (body.type === 'verification') return Response.json({ challenge: body.challenge });
      sent++;
      return Response.json({});
    });
    await subscribe(w.e, w.agent('muse'), { url: 'https://wake.example/hook' });
    await submitReport(w.e, w.agent('dot'), { summary: '밤 보고', idempotencyKey: 'r' });
    await deliverWakes(w.e, start);
    expect(sent).toBe(0);
    const task = await createHumanTask(w.e, { title: '호출', idempotencyKey: 'urgent' }, 'cli');
    await admin(w.e, 'pause', {});
    await deliverWakes(w.e, start + 1);
    expect(sent).toBe(0);
    expect(await (await w.request('/api/agent/inbox', w.lead.token)).json()).toEqual({ work: 0 });
    expect(await (await w.request('/api/agent/claim', w.lead.token, task)).json()).toEqual({ paused: 1 });
    await admin(w.e, 'resume', {});
    expect(await (await w.request('/api/agent/inbox', w.lead.token)).json()).toMatchObject({
      tickets: [{ id: task.id }],
    });
    for (const op of ['claim', 'complete'])
      expect((await w.request('/api/agent/' + op, w.lead.token, task)).status).toBe(200);
    await deliverWakes(w.e, start + 1);
    expect(sent).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});
it('410은 구독을 폐기하고 재시도 없이 폴백 알림을 남긴다', async () => {
  const w = await world('mcp_events');
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const p = JSON.parse(String(init.body));
    return p.type === 'verification'
      ? Response.json({ challenge: p.challenge })
      : new Response(null, { status: 410 });
  });
  await subscribe(w.e, w.agent('muse'), { url: 'https://wake.example/hook' });
  await createHumanTask(w.e, { title: '호출', idempotencyKey: 'urgent' }, 'cli');
  await deliverWakes(w.e);
  expect(w.count('subscriptions', "state='revoked'")).toBe(1);
  expect(w.count('channel_outbox', "event_key LIKE 'wakefail:%'")).toBe(1);
  expect(w.count('wake_events', "attempts=1 AND state='failed'")).toBe(1);
});
it('Slack 지시를 둘에게 배정하면 완료 두 건에 깨움 하나, 리더 최종 보고는 원문 스레드로 간다', async () => {
  const w = await slackWorld();
  const worker = await admin(w.e, 'add', { id: 'pickle', transport: 'rest' });
  if (!('token' in worker) || typeof worker.token !== 'string') throw new Error('missing token');
  const root = await inbound(await w.event('origin', '주간 계획'), w.e, w.c);
  expect(root.status).toBe(200);
  const t = w.sqlite.prepare('SELECT id FROM tickets').get()!;
  const rpc = async (path: string, token: string, data: Record<string, unknown>) => {
    const response = await w.request('/api/agent/' + path, token, data);
    expect(response.status).toBe(200);
    return response;
  };
  const res = await rpc('dispatch', w.lead.token, {
    parent_id: t.id,
    wake_mode: 'on_all_assigned',
    children: [
      { to: 'dot', title: 'a' },
      { to: 'pickle', title: 'b' },
    ],
    idem_key: 'batch',
  });
  const { children } = await res.json<{ children: { id: string; to_id: string }[] }>();
  for (const child of children) {
    const token = child.to_id === 'dot' ? w.work.token : worker.token;
    await rpc('claim', token, child);
    await rpc('complete', token, { id: child.id, summary: '워커 완료' });
  }
  expect(w.count('wake_events', "reason='all_assigned'")).toBe(1);
  await rpc('complete', w.lead.token, { id: t.id, summary: '최종 보고' });
  const posted: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    posted.push(JSON.parse(String(init.body)));
    return Response.json({ ok: true, ts: '100.2' });
  });
  await deliverChannels(w.e, [w.c]);
  expect(posted.filter((p) => p.text === '최종 보고')).toEqual([
    expect.objectContaining({ thread_ts: '100.1', reply_broadcast: true }),
  ]);
});
it('history 다음 페이지가 실패하면 새 루트를 만들지 않는다', async () => {
  const w = await slackWorld();
  await createHumanTask(w.e, { title: '밖', idempotencyKey: 'x' }, 'cli');
  const seen: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    seen.push(url);
    const p = JSON.parse(String(init.body));
    return p.cursor
      ? Response.json({ ok: false })
      : Response.json({ ok: true, messages: [], response_metadata: { next_cursor: 'next' } });
  });
  await deliverChannels(w.e, [w.c]);
  expect(seen).toEqual(Array(2).fill('https://slack.com/api/conversations.history'));
  expect(w.count('channel_bindings')).toBe(0);
  expect(w.count('channel_outbox', "state='pending'")).toBe(1);
});
it.each(['task', 'parent', 'all_cancelled'])(
  '종료 후 inbox와 다음 깨움에서 관련 결과 제외: %s',
  async (mode) => {
    const w = await world('mcp_events');
    const leader = w.agent('muse'),
      worker = w.agent('dot');
    const wakes: unknown[][] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (body.type === 'verification') return Response.json({ challenge: body.challenge });
      wakes.push(body.results);
      return Response.json({});
    });
    await subscribe(w.e, leader, { url: 'https://wake.example/hook' });
    const root = await createHumanTask(w.e, { title: 'task', to: '@leader', idempotencyKey: 'root' }, 'cli');
    await transition(w.e, leader, 'claim', root);
    if (mode === 'task') await transition(w.e, leader, 'complete', root);
    else {
      const parent = await dispatch(w.e, leader, {
        parent_id: root.id,
        idempotencyKey: 'children',
        children: [
          { to: 'dot', title: 'one' },
          { to: 'dot', title: 'two' },
        ],
      });
      for (const child of parent.children) {
        if (mode === 'all_cancelled') await transition(w.e, 'human', 'cancel', child);
        else {
          await transition(w.e, worker, 'claim', child);
          await transition(w.e, worker, 'complete', child);
        }
      }
      if (mode === 'parent') await transition(w.e, leader, 'complete', root);
    }
    expect(await (await w.request('/api/agent/inbox', w.lead.token)).json()).toEqual({ work: 0 });
    const report = await submitReport(w.e, worker, { summary: 'next', idempotencyKey: 'report' });
    await deliverWakes(w.e);
    expect(wakes).toEqual([[expect.objectContaining({ id: report.id })]]);
  },
);

it('활성 창구가 없으면 outbox만 소비하고 실패한 깨움과 배달 기록을 보존한다', async () => {
  const w = await world('mcp_events');
  await admin(w.e, 'channels', { channels: [] });
  await submitReport(w.e, w.agent('dot'), { idempotencyKey: 'r', summary: '보고' });
  await deliverWakes(w.e);
  await deliverChannels(w.e, [slack(w.e, async () => {})]);
  expect(w.count('channel_outbox', "event_key LIKE 'wakefail:%' AND state='delivered'")).toBe(1);
  expect(w.count('wake_events', "state='failed'")).toBe(1);
  expect(w.count('delivery_log', 'status=200')).toBe(0);
});

it('임대를 잃은 늦은 실패는 두 번째 배달의 성공을 바꾸지 않는다', async () => {
  const w = await slackWorld();
  const now = Date.now();
  w.sqlite
    .prepare(
      "INSERT INTO channel_outbox(id,event_key,kind,ref_id,state,next_try_at,created_at) VALUES('out','wakefail:b','notify','b','pending',?,?)",
    )
    .run(now, now);
  const second = { ...w.c, notifyHuman: vi.fn(async () => 'delivered') };
  const first = {
    ...w.c,
    notifyHuman: async () => {
      await deliverChannels(w.e, [second], now + 60001);
      throw new Error('late failure');
    },
  };
  await deliverChannels(w.e, [first], now);
  expect(second.notifyHuman).toHaveBeenCalledTimes(1);
  expect(w.count('channel_outbox', "state='delivered' AND attempts=2")).toBe(1);
  expect(w.sqlite.prepare('SELECT attempt,status FROM delivery_log').all()).toEqual([
    { attempt: 2, status: 200 },
  ]);
});

it.each([1, 3])(
  'disable 선점 직전에 %i번 새 티켓이 끼어들어도 applied와 비활성화는 일치한다',
  async (races) => {
    const w = await slackWorld();
    const original = w.e.DB.batch.bind(w.e.DB);
    let inserted = 0;
    const scope = {
      ...w.e,
      DB: {
        prepare: w.e.DB.prepare.bind(w.e.DB),
        batch: async (ops: D1PreparedStatement[]) => {
          if (inserted < races) {
            expect(w.count('inbound_events')).toBe(0);
            await createHumanTask(
              w.e,
              { to: 'dot', title: '경합', idempotencyKey: String(++inserted) },
              'api',
            );
          }
          return original(ops);
        },
      } as D1Database,
    };
    const run = async () => inbound(await w.slash('disable dot', 'race'), scope, w.c);
    if (races === 3) {
      await expect(run()).rejects.toMatchObject({ status: 409, message: 'not_disabled' });
      expect(w.agent('dot').enabled).toBe(1);
      expect(w.count('inbound_events')).toBe(0);
      expect(hasCommittedChanges(scope)).toBe(false);
    }
    await run();
    expect(hasCommittedChanges(scope)).toBe(true);
    expect(w.agent('dot').enabled).toBe(0);
    expect(w.count('tickets', "close_reason='agent_disabled'")).toBe(races);
    expect(w.count('inbound_events', "outcome='applied'")).toBe(1);
    await run();
    expect(w.count('results', "kind='closed'")).toBe(races);
  },
);

it('관리 정책의 하위 마감과 자정을 넘는 조용한 시간이 배정과 깨움에 반영된다', async () => {
  const w = await world('mcp_events');
  const now = Date.UTC(2030, 0, 1, 16);
  vi.useFakeTimers({ now });
  try {
    const headers = await humanHeaders(w.e);
    const put = (name: string, hours: unknown) =>
      w.request('/api/admin/policy/' + name, undefined, { hours }, headers, 'PUT');
    for (const value of [0, 721, 1.5, '24']) expect((await put('child-deadline', value)).status).toBe(400);
    for (const value of ['24-08', '23-25', '2-08', null])
      expect((await put('quiet-hours', value)).status).toBe(400);
    expect((await put('child-deadline', 48)).status).toBe(200);
    expect((await put('quiet-hours', '23-08')).status).toBe(200);
    const parent = await dispatch(w.e, w.agent('muse'), {
      idempotencyKey: 'p',
      children: [{ to: 'dot', title: '하위' }],
    });
    const child = parent.children[0];
    expect(w.sqlite.prepare('SELECT deadline_at FROM tickets WHERE id=?').get(child.id)?.deadline_at).toBe(
      now + 48 * 3600000,
    );
    await transition(w.e, w.agent('dot'), 'claim', child);
    await transition(w.e, w.agent('dot'), 'complete', child);
    await createHumanTask(w.e, { title: '사람 지시', idempotencyKey: 'h' }, 'api');
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) =>
      Response.json({ challenge: JSON.parse(String(init.body)).challenge }),
    );
    await subscribe(w.e, w.agent('muse'), { url: 'https://wake.example/cb' });
    await deliverWakes(w.e, now);
    expect(w.count('wake_events', "reason='human' AND state='delivered'")).toBe(1);
    expect(w.sqlite.prepare("SELECT state,next_try_at FROM wake_events WHERE reason='each'").get()).toEqual({
      state: 'pending',
      next_try_at: now + 60000,
    });
    expect((await put('quiet-hours', '')).status).toBe(200);
    await deliverWakes(w.e, now + 60000);
    expect(w.count('wake_events', "reason='each' AND state='delivered'")).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

it('깨움 배달 중 도착한 다음 묶음도 리더의 시간당 한도를 지킨다', async () => {
  const w = await world('mcp_events');
  w.sqlite.exec(`UPDATE agents SET policy='{"max_per_hour":1}' WHERE id='muse'`);
  let sent = 0;
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (body.type === 'verification') return Response.json({ challenge: body.challenge });
    if (++sent === 1) {
      await submitReport(w.e, w.agent('dot'), { idempotencyKey: 'two', summary: '보고 2' });
      await deliverWakes(w.e);
    }
    return Response.json({});
  });
  await subscribe(w.e, w.agent('muse'), { url: 'https://wake.example/cb', ttlMs: 86400000 });
  await submitReport(w.e, w.agent('dot'), { idempotencyKey: 'one', summary: '보고 1' });
  await deliverWakes(w.e);
  await deliverWakes(w.e);
  expect(sent).toBe(1);
  expect(w.count('wake_events', "state='pending'")).toBe(1);
  await deliverWakes(w.e, Date.now() + 3600001);
  expect(sent).toBe(2);
});

it.each([410, 413])('두 번째 깨움 성공 후 늦은 %i 응답은 부수 효과를 남기지 않는다', async (status) => {
  const w = await world('mcp_events');
  await createHumanTask(w.e, { title: '호출', idempotencyKey: 'wake' }, 'api');
  const now = Date.now();
  let sends = 0;
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (body.type === 'verification') return Response.json({ challenge: body.challenge });
    if (++sends === 1) {
      await deliverWakes(w.e, now + 60001);
      return new Response(null, { status });
    }
    return new Response(null, { status: 200 });
  });
  await subscribe(w.e, w.agent('muse'), { url: 'https://wake.example/hook' });
  await deliverWakes(w.e, now);
  expect(w.count('subscriptions', "state='active'")).toBe(1);
  expect(w.count('channel_outbox', "event_key LIKE 'wakefail:%'")).toBe(0);
  expect(w.count('wake_events', "attempts=2 AND state='delivered'")).toBe(1);
  expect(w.sqlite.prepare("SELECT attempt,status FROM delivery_log WHERE outbox='wake_events'").all()).toEqual([
    { attempt: 2, status: 200 },
  ]);
});

it('다른 창구에서 종료하면 그 창구를 배달 대상에서 제외한다', async () => {
  const w = await world();
  const task = await createHumanTask(w.e, { title: '종료', idempotencyKey: 'task' }, 'api');
  w.sqlite.prepare("UPDATE settings SET value=? WHERE key='human_channels'").run(JSON.stringify(['pwa']));
  await inbound(new Request('https://chute.example/close'), w.e, {
    ...slack(w.e, async () => {}),
    id: 'pwa',
    parseInbound: async () => ({ kind: 'close', external: null, source: 'pwa_command', key: 'close', input: task }),
  });
  expect(w.count('channel_outbox', "event_key LIKE 'update:%:done' AND skip_channel='pwa'")).toBe(1);
});

it('API에서 리더에게 보낸 여섯 줄 메시지를 창구에 원문으로 배달한다', async () => {
  const w = await slackWorld();
  const task = await createHumanTask(w.e, { title: '원문', idempotencyKey: 'task' }, 'slack');
  const body = '@leader 첫 줄\n둘\n셋\n넷\n다섯\n여섯';
  await addHumanMessage(w.e, { threadId: task.threadId, idempotencyKey: 'message', body }, 'api');
  const postUpdate = vi.fn(async () => 'C:100');
  await deliverChannels(w.e, [{ ...w.c, findRoot: async () => null, postUpdate }]);
  expect(postUpdate).toHaveBeenCalledWith(expect.objectContaining({ text: body }), null);
});

it('구독 조회 후 subscribe가 커밋되면 실패 처리와 폴백을 건너뛴다', async () => {
  const w = await world('mcp_events');
  await submitReport(w.e, w.agent('dot'), { summary: '대기', idempotencyKey: 'race' });
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) =>
    Response.json(JSON.parse(String(init.body))),
  );
  const batch = w.e.DB.batch.bind(w.e.DB);
  vi.spyOn(w.e.DB, 'batch').mockImplementationOnce(async (ops) => {
    await subscribe(w.e, w.agent('muse'), { url: 'https://wake.example/cb' });
    return batch(ops);
  });
  await deliverWakes(w.e);
  expect(w.count('wake_events', "state='pending'")).toBe(1);
  expect(w.count('channel_outbox', "event_key LIKE 'wakefail:%'")).toBe(0);
});

it('만료된 sending은 앞선 pending을 막지 않고 시간당 한도가 풀리면 회수된다', async () => {
  const w = await world('mcp_events');
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) =>
    Response.json(JSON.parse(String(init.body))),
  );
  await subscribe(w.e, w.agent('muse'), { url: 'https://wake.example/cb', ttlMs: 86400000 });
  w.sqlite.exec(`UPDATE agents SET policy='{"max_per_hour":1}' WHERE id='muse'`);
  for (const key of ['A', 'B'])
    await submitReport(w.e, w.agent('dot'), { summary: key, idempotencyKey: key });
  const t = Date.now();
  w.sqlite
    .prepare(
      `UPDATE wake_events SET batch_id='B',state='sending',attempts=1,
    delivered_to='muse',lease_until=?,created_at=? WHERE rowid=(SELECT max(rowid) FROM wake_events)`,
    )
    .run(t, t + 1);
  await deliverWakes(w.e, t);
  expect(w.count('wake_events', "state='delivered' AND batch_id!='B'")).toBe(1);
  await deliverWakes(w.e, t + 3600001);
  expect(w.count('wake_events', "state='delivered' AND batch_id='B' AND attempts=2")).toBe(1);
});

it('채널 배달이 65초 걸리면 다음 행과 루트에 새 임대를 잡고 pause 뒤에는 멈춘다', async () => {
  const w = await slackWorld();
  for (const key of ['1', '2', '3'])
    await createHumanTask(w.e, { to: 'dot', title: key, idempotencyKey: key }, 'api');
  let t = Date.now();
  const start = t;
  const leases: unknown[] = [];
  await deliverChannels(
    w.e,
    [
      {
        ...w.c,
        findRoot: async () => null,
        postUpdate: async (event) => {
          leases.push(
            w.sqlite
              .prepare(
                `SELECT o.lease_until AS outbox,r.lease_until AS root
        FROM channel_outbox o JOIN channel_root_leases r ON r.thread_id=o.thread_id WHERE o.id=?`,
              )
              .get(event.id),
          );
          if (leases.length === 1) t += 65000;
          else await admin(w.e, 'pause', {});
          return event.id;
        },
      },
    ],
    () => t,
  );
  expect(leases).toEqual([start, start + 65000].map((t) => ({ outbox: t + 60000, root: t + 60000 })));
  expect(w.count('channel_outbox', "state='pending' AND attempts=0")).toBe(1);
  expect(w.count('delivery_log', 'at=' + t)).toBe(2);
});

it('한도 알림은 전부 실패하면 재시도하고 하나라도 성공하면 쿨다운을 지킨다', async () => {
  const w = await slackWorld();
  vi.resetModules();
  const { activeChannels, quotaAlert } = await import('../src/domain/channels');
  await activeChannels(w.e);
  const now = Date.now();
  const failed = {
    ...w.c,
    notifyHuman: vi.fn(async () => {
      throw new Error('offline');
    }),
  };
  const ok = { ...w.c, notifyHuman: vi.fn(async () => 'ok') };
  await quotaAlert(w.e, [failed], now);
  await quotaAlert(w.e, [failed, ok], now);
  await quotaAlert(w.e, [ok], now);
  expect(failed.notifyHuman).toHaveBeenCalledTimes(2);
  expect(ok.notifyHuman).toHaveBeenCalledTimes(1);
});

async function emailWorld() {
  const w = await world();
  const send = vi.fn(async () => ({ messageId: 'sent' }));
  Object.assign(w.e, {
    WAKE_EMAIL: { send },
    WAKE_EMAIL_FROM: 'from@example.org',
    ALLOWED_HUMAN_EMAIL: 'to@example.org',
  });
  await admin(w.e, 'policy', { id: 'dot', email_wake: true });
  return {
    ...w,
    send,
    morning: Date.UTC(2026, 0, 1),
    ticket: (key: string) =>
      createHumanTask(
        w.e,
        { to: 'dot', title: '비공개 제목', body: '비공개 본문', idempotencyKey: key },
        'api',
      ),
  };
}

it('이메일은 고정 문구만 보내고 5분 후에도 열린 새 티켓만 알린다', async () => {
  const w = await emailWorld();
  const wake = (minutes: number) => deliverEmailWakes(w.e, w.morning + minutes * 60000);
  await w.ticket('1');
  await wake(0);
  expect(w.send).toHaveBeenCalledExactlyOnceWith({
    from: 'from@example.org',
    to: 'to@example.org',
    subject: 'Chute Wake',
    text: 'chute-wake',
  });
  await wake(6);
  expect(w.send).toHaveBeenCalledTimes(1);
  await w.ticket('2');
  await wake(6);
  await w.ticket('3');
  await wake(10);
  expect(w.send).toHaveBeenCalledTimes(2);
  await wake(11);
  expect(w.send).toHaveBeenCalledTimes(3);
  const last = await w.ticket('4');
  await transition(w.e, w.agent('dot'), 'claim', last);
  await wake(16);
  await transition(w.e, w.agent('dot'), 'complete', last);
  await wake(17);
  expect(w.send).toHaveBeenCalledTimes(3);
});

it('이메일은 새벽, quiet hours, pause 동안 보류하고 아침에 재개하며 오래된 로그를 지운다', async () => {
  const w = await emailWorld();
  await w.ticket('night');
  await deliverEmailWakes(w.e, w.morning - 7 * 3600000);
  await admin(w.e, 'quiet_hours', { hours: '09-10' });
  await deliverEmailWakes(w.e, w.morning);
  await admin(w.e, 'quiet_hours', { hours: '' });
  await admin(w.e, 'pause', {});
  await deliverEmailWakes(w.e, w.morning);
  expect(w.send).not.toHaveBeenCalled();
  await admin(w.e, 'resume', {});
  await deliverEmailWakes(w.e, w.morning);
  expect(w.send).toHaveBeenCalledTimes(1);
  expect(w.count('delivery_log', "outbox='worker_email_wakes' AND status=200")).toBe(1);
  await sweep(w.e, [], w.morning + 14 * 86400000);
  expect(w.count('delivery_log')).toBe(0);
});

it.each([false, true])(
  '실패 쿨다운과 임대 전환 뒤 늦은 이메일 완료 무시를 확인한다 (실패=%s)',
  async (lateFailure) => {
    const w = await emailWorld();
    await w.ticket('retry');
    w.send.mockRejectedValueOnce(new Error('offline'));
    await deliverEmailWakes(w.e, w.morning);
    expect(
      w.count('worker_email_wakes', 'last_ticket_seq=0 AND last_sent_at=' + w.morning + ' AND lease_until IS NULL'),
    ).toBe(1);
    await deliverEmailWakes(w.e, w.morning + 4 * 60000);
    expect(w.send).toHaveBeenCalledTimes(1);
    expect(w.count('delivery_log')).toBe(1);

    const retryAt = w.morning + 5 * 60000;
    w.send.mockImplementationOnce(async () => {
      await deliverEmailWakes(w.e, retryAt + 59999);
      await deliverEmailWakes(w.e, retryAt + 60000);
      if (lateFailure) throw new Error('late');
      return { messageId: 'late' };
    });
    await deliverEmailWakes(w.e, retryAt);
    expect(w.send).toHaveBeenCalledTimes(3);
    expect(w.sqlite.prepare('SELECT status,at FROM delivery_log ORDER BY id').all()).toEqual([
      { status: 0, at: w.morning },
      { status: 200, at: retryAt + 60000 },
    ]);
    expect(w.count('worker_email_wakes', 'last_ticket_seq=1 AND last_sent_at=' + (retryAt + 60000))).toBe(
      1,
    );
  },
);

it('리더는 사람 지시와 워커 완료 보고로 메일 깨우되 부모 티켓만으로는 깨우지 않는다', async () => {
  const w = await emailWorld();
  w.sqlite.exec("UPDATE agents SET policy=json_patch(policy,'{\"email_wake\":true}') WHERE id='muse'");
  await admin(w.e, 'policy', { id: 'dot', email_wake: false });
  await createHumanTask(w.e, { to: '@leader', title: '리더 일', idempotencyKey: 'lead-1' }, 'api');
  await deliverEmailWakes(w.e, w.morning);
  expect(w.send).toHaveBeenCalledTimes(1);
  const dispatched = await dispatch(w.e, w.agent('muse'), {
    children: [{ to: 'dot', title: '하위' }],
    idempotencyKey: 'lead-dispatch',
  });
  await deliverEmailWakes(w.e, w.morning + 5 * 60000);
  expect(w.send).toHaveBeenCalledTimes(1);
  const child = (dispatched as { children: { id: string }[] }).children[0];
  await transition(w.e, w.agent('dot'), 'claim', child);
  await transition(w.e, w.agent('dot'), 'complete', child);
  await deliverEmailWakes(w.e, w.morning + 6 * 60000);
  expect(w.send).toHaveBeenCalledTimes(2);
});

it('sweep 뒤 티켓 rowid가 재사용되어도 새 배정을 깨운다', async () => {
  const w = await emailWorld();
  const old = await w.ticket('old');
  await deliverEmailWakes(w.e, w.morning);
  await transition(w.e, 'human', 'complete', old);
  const expires = Number(
    w.sqlite.prepare('SELECT expires_at FROM tickets WHERE id=?').get(String(old.id))?.expires_at,
  );
  await sweep(w.e, [], expires);
  expect(w.count('tickets')).toBe(0);
  await w.ticket('new');
  await deliverEmailWakes(w.e, w.morning + 5 * 60000);
  expect(w.send).toHaveBeenCalledTimes(2);
});

it('cron에서 채널 처리 중 09시가 되면 같은 주기에 이메일을 보낸다', async () => {
  const w = await emailWorld();
  await admin(w.e, 'channels', { channels: ['slack'] });
  await w.ticket('dawn');
  let t = w.morning - 1;
  w.sqlite.prepare('UPDATE channel_outbox SET next_try_at=?').run(t);
  await cron(w.e, [{
    ...slack(w.e, async () => {}),
    findRoot: async () => null,
    postUpdate: async () => {
      t = w.morning;
      return 'C:1';
    },
  }], () => t);
  expect(w.send).toHaveBeenCalledTimes(1);
});

it.each(['pause', 'expire'])('웹훅 선점 직전 %s 변경을 반영한다', async change => {
  const w = await world('mcp_events');
  const fetch = vi.fn(async (_url: string, init: RequestInit) => Response.json(JSON.parse(String(init.body))));
  vi.stubGlobal('fetch', fetch);
  await subscribe(w.e, w.agent('muse'), { url: 'https://wake.example/cb', ttlMs: 3600000 });
  await submitReport(w.e, w.agent('dot'), { summary: '작업', idempotencyKey: 'wake' });
  const now = Date.now();
  let first = true;
  await deliverWakes(w.e, () => {
    if (first) {
      first = false;
      return now;
    }
    if (change === 'pause') w.sqlite.exec("UPDATE settings SET value='1' WHERE key='global_pause'");
    return change === 'expire' ? now + 3600000 : now;
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(w.count('wake_events', "state='pending' AND attempts=0")).toBe(1);
});
