import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { buildCliRequest } from '../src/cli/chute';
import { humanHeaders } from './helpers/access';
import worker from '../src/index';
import { it, expect, vi } from 'vitest';
import { world } from './helpers/world';
import { createHumanTask, addHumanMessage, dispatch, sendTicket } from '../src/domain/tickets';
import { transition } from '../src/domain/transition';
import { disableAgent, addAgent, setLeader, setLeaderEligibility } from '../src/domain/agents';
import { submitReport, getResult } from '../src/domain/results';
import { sweep } from '../src/domain/cron';
it('REST 리더가 사람 지시를 가져와 배정하고 결과 확인 뒤 부모를 닫는다', async () => {
  const w = await world();
  const route = async (path: string, p?: Record<string, unknown>, token = w.lead.token) => {
    const res = await w.request('/api/agent/' + path, token, p);
    const data = await res.json<any>();
    expect(res.status, JSON.stringify(data)).toBe(200);
    return data;
  };
  const { id } = await createHumanTask(w.e, { title: '작업', to: '@muse', idempotencyKey: 'human' }, 'cli');
  expect(await route('agents')).toMatchObject([{ id: 'dot' }]);
  await route('claim', { id });
  const p = { parent_id: id, children: [{ to: 'dot', title: '조사' }], idempotencyKey: 'dispatch' };
  const parent = await route('dispatch', p);
  expect(await route('dispatch', { ...p, children: [{ to: 'missing', title: '재전송' }] })).toEqual(parent);
  expect(
    (await w.request('/api/agent/dispatch', w.lead.token, { ...p, idempotencyKey: 'another' })).status,
  ).toBe(409);
  const child = parent.children[0].id;
  await route('claim', { id: child }, w.work.token);
  await route('complete', { id: child, summary: '조사 끝', trust: 'human_direct' }, w.work.token);
  const inbox = await route('inbox');
  const result = inbox.results.find((r: { ticket_id: string }) => r.ticket_id === child);
  expect((await route('results/' + result.id)).trust).toBe('agent_report');
  expect(await route('ack', { ids: [result.id] })).toEqual({ acked: 1 });
  await route('complete', { id, summary: '완료' });
  expect(w.count('results', "kind='final' AND audience='human'")).toBe(1);
  expect(w.count('wake_events')).toBe(2);
});
it('동일 리더 재지정, 활성 리더 교체 및 워커 고정 티켓 보호', async () => {
  const w = await world(),
    leader = w.agent('muse');
  const t = await createHumanTask(w.e, { title: '지시', to: '@dot', idempotencyKey: 'fixed' }, 'cli');
  await setLeaderEligibility(w.e, 'dot', true);
  await expect(setLeader(w.e, 'dot')).rejects.toThrow();
  await expect(transition(w.e, leader, 'cancel', t)).rejects.toThrow('forbidden');
  await transition(w.e, 'human', 'cancel', t);
  const active = await createHumanTask(w.e, { title: '이관', idempotencyKey: 'active' }, 'cli');
  await transition(w.e, leader, 'claim', active);
  await setLeader(w.e, 'muse');
  expect(w.count('tickets', "status='claimed'")).toBe(1);
  await setLeader(w.e, 'dot');
  expect(w.count('tickets', "status='open' AND to_id='dot'")).toBe(1);
  await expect(
    dispatch(w.e, leader, { children: [{ to: 'muse', title: '거부' }], idempotencyKey: 'stale' }),
  ).rejects.toThrow();
});
it('마지막 취소의 parent_ready를 재전송해도 결과와 깨움이 늘지 않는다', async () => {
  const w = await world(),
    leader = w.agent('muse'),
    worker = w.agent('dot');
  const parent = await dispatch(w.e, leader, {
    children: [
      { to: 'dot', title: 'one' },
      { to: 'dot', title: 'two' },
    ],
    wake_mode: 'on_all_assigned',
    idempotencyKey: 'p',
  });
  const [first, last] = parent.children;
  await transition(w.e, worker, 'claim', first);
  await transition(w.e, worker, 'fail', first);
  const cancel = () => transition(w.e, leader, 'cancel', last);
  const ready = await cancel();
  expect(ready.parent_ready).toBe(true);
  expect(await cancel()).toEqual(ready);
  expect(w.count('wake_events')).toBe(0);
  expect(w.count('results')).toBe(1);
});
it('R7 전원 취소와 R2 부모 종료 연쇄', async () => {
  const w = await world(),
    a = w.agent('muse');
  const make = (k: string) =>
    dispatch(w.e, a, { idempotencyKey: k, children: [{ to: 'dot', title: '조사' }] });
  const p = await make('1');
  await transition(w.e, 'human', 'cancel', p.children[0]);
  expect(w.count('tickets', "close_reason='all_children_cancelled'")).toBe(1);
  expect(w.count('results')).toBe(0);
  const second = await make('2');
  await transition(w.e, a, 'complete', second);
  expect(w.count('tickets', "close_reason='parent_closed'")).toBe(1);
  await expect(transition(w.e, w.agent('dot'), 'complete', second.children[0])).rejects.toThrow(
    'parent_closed',
  );
});
it('수신자 하나가 없으면 배정 전체 거부, 비활성화 시 단독 티켓마다 시스템 결과', async () => {
  const w = await world(),
    a = w.agent('muse');
  await expect(
    dispatch(w.e, a, {
      idempotencyKey: 'x',
      children: [
        { to: 'dot', title: 'A' },
        { to: 'bad', title: 'B' },
      ],
    }),
  ).rejects.toThrow();
  expect(w.count('tickets')).toBe(0);
  for (const k of ['1', '2']) await sendTicket(w.e, a, { idempotencyKey: k, to: 'dot', title: k });
  await disableAgent(w.e, 'dot');
  expect(w.count('results', "trust='system_event' AND summary IS NULL AND idem_key IS NULL")).toBe(2);
  expect(w.count('wake_events')).toBe(2);
});
it('사람 입력과 독립 보고의 필수 키, 승자 파생 효과 및 전문 회수', async () => {
  const w = await world(),
    msg = { body: '본문', to: '@leader', idempotencyKey: 'm' };
  await expect(createHumanTask(w.e, { title: 'x' }, 'cli')).rejects.toThrow('idempotencyKey');
  const t = await createHumanTask(w.e, { title: '지시', idempotencyKey: 'h' }, 'cli');
  for (let i = 0; i < 2; i++) await addHumanMessage(w.e, { ...msg, threadId: t.id }, 'cli');
  const p = { summary: '1\n2\n3\n4\n5\n6', detail: '전체', idempotencyKey: 'r' };
  const report = await submitReport(w.e, w.agent('dot'), p);
  expect(await submitReport(w.e, w.agent('dot'), p)).toEqual(report);
  expect(await getResult(w.e, w.agent('muse'), String(report.id))).toMatchObject({
    detail: '6\n전체',
    summary: '1\n2\n3\n4\n5',
    ticket_id: null,
  });
  expect(w.count('messages')).toBe(1);
  expect(w.count('wake_events')).toBe(3);
});
it('sweep은 열린 트리와 미만료 하위를 보존하고 만료 뒤 종속 행을 청소한다', async () => {
  const w = await world(),
    p = await dispatch(w.e, w.agent('muse'), {
      idempotencyKey: 'p',
      children: [{ to: 'dot', title: 'job' }],
    });
  await transition(w.e, 'human', 'complete', p.children[0]);
  await sweep(w.e, [], Date.now() + 20 * 86400000);
  expect(w.count('tickets')).toBe(2);
  await transition(w.e, 'human', 'complete', p);
  w.sqlite.prepare('UPDATE tickets SET expires_at=0 WHERE id=?').run(p.id);
  await sweep(w.e, []);
  expect(w.count('tickets')).toBe(2);
  await sweep(w.e, [], Date.now() + 20 * 86400000);
  expect(w.count('tickets') + w.count('results') + w.count('channel_outbox') + w.count('wake_events')).toBe(
    0,
  );
});
it('GET 전용 조회·프리페치는 쓰기 0이고 완료 재시도는 ok', async () => {
  const w = await world();
  const g = await addAgent(w.e, { id: 'tiny', transport: 'get_only' });
  const base = '/g/' + g.token + '/';
  const changes = () => w.sqlite.prepare('SELECT total_changes() AS n').get()?.n;
  const before = changes();
  expect(await (await w.request(base + 'inbox')).text()).toBe('0');
  expect(changes()).toBe(before);
  const t = await sendTicket(w.e, w.agent('muse'), { to: 'tiny', title: 'A', idempotencyKey: 'g' });
  const path = base + 'done?id=' + t.id;
  expect((await w.request(path, undefined, undefined, { 'Sec-Purpose': 'prefetch' })).status).toBe(204);
  for (let i = 0; i < 2; i++) expect(await (await w.request(path)).text()).toBe('ok');
  expect(w.count('results')).toBe(1);
  expect((await w.request('/g/' + w.lead.token + '/inbox')).status).toBe(403);
});
it('동시 배정은 한 번만 봉인하고 마지막 하위 완료가 all 깨움 하나를 만든다', async () => {
  const w = await world(),
    a = w.agent('muse'),
    b = w.agent('dot');
  const root = await createHumanTask(w.e, { idempotencyKey: 'root', title: '원문' }, 'cli');
  const assign = (key: string) =>
    dispatch(w.e, a, {
      parent_id: root.id,
      wake_mode: 'on_all_assigned',
      idempotencyKey: key,
      children: [
        { to: b.id, title: 'a' },
        { to: b.id, title: 'b' },
      ],
    });
  const attempts = await Promise.allSettled([assign('first'), assign('second')]);
  expect(attempts.filter((t) => t.status === 'fulfilled')).toHaveLength(1);
  const children = w.sqlite
    .prepare('SELECT id,deadline_at-created_at AS deadline FROM tickets WHERE parent_id=?')
    .all(String(root.id));
  expect(children.map((c) => c.deadline)).toEqual([86400000, 86400000]);
  await expect(transition(w.e, a, 'claim', root)).rejects.toThrow('not_claimable');
  await Promise.all(children.map((c) => transition(w.e, b, 'claim', c)));
  await Promise.all(children.map((c) => transition(w.e, b, 'complete', c)));
  expect(w.count('wake_events', "reason='all_assigned'")).toBe(1);
  expect(w.count('results', "kind='closed'")).toBe(2);
});
it('빈 배정·리더 자신·비활성 수신자·다른 부모에서 키 재사용을 거부한다', async () => {
  const w = await world(),
    a = w.agent('muse');
  await expect(dispatch(w.e, a, { children: [], idempotencyKey: 'p' })).rejects.toThrow('invalid_children');
  const root = await createHumanTask(w.e, { title: 'one', idempotencyKey: 'one' }, 'cli');
  const other = await createHumanTask(w.e, { title: 'two', idempotencyKey: 'two' }, 'cli');
  const p = { idempotencyKey: 'dispatch', parent_id: root.id, children: [{ to: 'dot', title: 'x' }] };
  await dispatch(w.e, a, p);
  await expect(dispatch(w.e, a, { ...p, parent_id: other.id })).rejects.toThrow('not_dispatchable');
  await disableAgent(w.e, 'dot');
  for (const to of ['dot', 'muse']) {
    await expect(
      dispatch(w.e, a, { ...p, idempotencyKey: to, parent_id: other.id, children: [{ to, title: 'x' }] }),
    ).rejects.toThrow();
    await expect(sendTicket(w.e, a, { to, title: 'x', idempotencyKey: to })).rejects.toThrow();
  }
  expect(w.count('tickets', "kind='parent'")).toBe(1);
});
it('리더가 단독 티켓을 취소한 뒤 사람 재시도는 결과·알림을 추가하지 않는다', async () => {
  const w = await world(),
    a = w.agent('muse');
  const t = await sendTicket(w.e, a, { to: 'dot', title: 'job', idempotencyKey: 'k' });
  await transition(w.e, a, 'cancel', t);
  const changes = () => w.sqlite.prepare('SELECT total_changes() AS n').get();
  const before = changes();
  await expect(transition(w.e, 'human', 'cancel', t)).rejects.toThrow('closed');
  expect(changes()).toEqual(before);
  expect(w.count('results') + w.count('wake_events')).toBe(0);
});
it('DDL이 scope·transport 불일치와 활성 리더 자격 해제를 막는다', async () => {
  const w = await world();
  for (const set of ["transport='get_only'", "scope='get_only'", 'enabled=0', 'leader_eligible=0']) {
    expect(() => w.sqlite.exec('UPDATE agents SET ' + set + " WHERE role='leader'")).toThrow(/CHECK/);
  }
  for (const set of ["transport='get_only'", "scope='get_only'"])
    expect(() => w.sqlite.exec('UPDATE agents SET ' + set + " WHERE role='worker'")).toThrow(/CHECK/);
  expect(w.agent('muse').role).toBe('leader');
});
it('사람 메시지에서 @워커에게 파생한 작업은 재시도해도 하나다', async () => {
  const w = await world(),
    root = await createHumanTask(w.e, { title: 'job', idempotencyKey: 'h' }, 'cli');
  const p = { body: '워커 지시', to: '@dot', threadId: root.id, idempotencyKey: 'm' };
  await expect(addHumanMessage(w.e, { ...p, idempotencyKey: '' }, 'cli')).rejects.toThrow('idempotencyKey');
  await Promise.all([addHumanMessage(w.e, p, 'cli'), addHumanMessage(w.e, p, 'cli')]);
  expect(w.count('tickets', "to_id='dot' AND owner_role IS NULL AND created_trust='human_direct'")).toBe(1);
  expect(w.count('messages')).toBe(1);
});
it('시간 초과는 system_event이며 만료 임대만 회수한다', async () => {
  const { cron } = await import('../src/domain/cron');
  const w = await world(),
    a = w.agent('muse'),
    b = w.agent('dot');
  const job = (k: string) => sendTicket(w.e, a, { to: 'dot', title: 'job', idempotencyKey: k });
  const t = await job('timeout'),
    lease = await job('lease');
  async function expectUnclaimed() {
    for (const op of ['complete', 'fail']) {
      const res = await w.request('/api/agent/' + op, w.work.token, lease);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'not_claimed', hint: 'claim ticket before completing' });
    }
  }
  await expectUnclaimed();
  const rpc = await w.request('/mcp', w.work.token, {
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'complete', arguments: lease },
  });
  expect(rpc.status).toBe(200);
  expect(await rpc.json()).toEqual({
    jsonrpc: '2.0',
    id: 7,
    result: {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({ error: 'not_claimed', hint: 'claim ticket before completing' }),
        },
      ],
    },
  });
  await transition(w.e, b, 'claim', lease);
  w.sqlite.prepare('UPDATE tickets SET claim_until=0 WHERE id=?').run(String(lease.id));
  w.sqlite.prepare('UPDATE tickets SET deadline_at=0 WHERE id=?').run(String(t.id));
  await cron(w.e, []);
  await expectUnclaimed();
  await expect(transition(w.e, b, 'fail', t)).rejects.toThrow('closed');
  expect(w.count('tickets', "status='open' AND claim_until IS NULL")).toBe(1);
  expect(w.count('results', "outcome='timed_out' AND author_type='system' AND summary IS NULL")).toBe(1);
});
it('MCP send_ticket·report 같은 키를 다시 보내도 ID와 쓰기 수가 같다', async () => {
  const w = await world(),
    call = (token: string, name: string, args: Record<string, unknown>) =>
      w.request('/mcp', token, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      });
  for (const [token, name, args] of [
    [w.lead.token, 'send_ticket', { to: 'dot', title: 'send', idem_key: 'k' }],
    [w.work.token, 'report', { summary: '보고', idem_key: 'k' }],
  ] as const) {
    const first = await (await call(token, name, args)).json();
    expect(first).toMatchObject({ result: { structuredContent: { id: expect.any(String) } } });
    expect(await (await call(token, name, args)).json()).toEqual(first);
  }
  expect([w.count('tickets'), w.count('results'), w.count('wake_events')]).toEqual([1, 1, 1]);
});
it('승격 직전 수신자와 리더가 바뀌면 단독 배정·기존 부모 전환 모두 쓰기 0', async () => {
  const w = await world(),
    a = w.agent('muse'),
    t = await createHumanTask(w.e, { title: 'root', idempotencyKey: 'root' }, 'api');
  await setLeaderEligibility(w.e, 'dot', 1);
  await setLeader(w.e, 'dot');
  const changes = () => w.sqlite.prepare('SELECT total_changes() AS n').get();
  const before = changes();
  await expect(
    dispatch(w.e, a, { parent_id: t.id, idempotencyKey: 'x', children: [{ to: 'dot', title: 'job' }] }),
  ).rejects.toThrow('forbidden');
  await expect(sendTicket(w.e, a, { to: 'dot', title: 'job', idempotencyKey: 'k' })).rejects.toThrow(
    'forbidden',
  );
  expect(changes()).toEqual(before);
});
it('사람이 맡긴 부모의 모든 하위가 취소되면 부모만 system_event 알림을 보낸다', async () => {
  const w = await world(),
    a = w.agent('muse'),
    t = await createHumanTask(w.e, { title: 'tag', idempotencyKey: 'h' }, 'cli');
  const p = await dispatch(w.e, a, {
    parent_id: t.id,
    idempotencyKey: 'd',
    children: [{ to: 'dot', title: 'job' }],
  });
  await transition(w.e, a, 'cancel', p.children[0]);
  expect(w.count('results', "kind='closed' AND audience='human' AND trust='system_event'")).toBe(1);
  expect(w.count('wake_events', "reason!='human'")).toBe(0);
});
it('GET 늦은 완료와 재시도는 부모 종료·실패 사유를 구분하고 경로 토큰을 숨긴다', async () => {
  const w = await world(),
    a = w.agent('muse'),
    g = await addAgent(w.e, { id: 'tiny', transport: 'get_only' });
  const p = await dispatch(w.e, a, { idempotencyKey: 'd', children: [{ to: 'tiny', title: 'job' }] });
  await transition(w.e, a, 'complete', p);
  const res = await w.request('/g/' + g.token + '/done?t=' + p.children[0].id);
  expect(res.status).toBe(409);
  expect(await res.text()).toBe('parent_closed');
  expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
  const t = await sendTicket(w.e, a, { to: 'tiny', title: 'job', idempotencyKey: 'direct' });
  await w.request('/g/' + g.token + '/fail?t=' + t.id + '&s=no');
  expect(await (await w.request('/g/' + g.token + '/done?t=' + t.id)).text()).toBe('closed');
});
it('독립 보고·wakefail·빈 스레드 메시지·inbound 이벤트는 로그부터 지운다', async () => {
  const w = await world(),
    r = await submitReport(w.e, w.agent('dot'), { summary: 'r', idempotencyKey: 'r' });
  const task = await createHumanTask(w.e, { title: 't', idempotencyKey: 't' }, 'slack', {
    channel: 'slack',
    external: 'C:10',
  });
  await addHumanMessage(w.e, { body: 'msg', threadId: task.id, idempotencyKey: 'm' }, 'cli');
  await transition(w.e, 'human', 'complete', task);
  w.sqlite.exec("INSERT INTO inbound_events VALUES('slack','e','close','noop',NULL,'nonce',0)");
  w.sqlite.exec(
    "INSERT INTO channel_outbox(id,event_key,kind,ref_id,state,next_try_at,created_at) VALUES('wakefail','wakefail:B','notify','B','delivered',0,0)",
  );
  w.sqlite.exec(
    "INSERT INTO delivery_log(outbox,ref,attempt,channel,at) SELECT 'channel_outbox',id,1,'slack',0 FROM channel_outbox",
  );
  w.sqlite.exec(
    "INSERT INTO delivery_log(outbox,ref,attempt,channel,at) SELECT 'wake_events',id,1,'webhook',0 FROM wake_events",
  );
  const { slack } = await import('../src/adapters/human/slack');
  const { forgetBindings } = await import('../src/domain/channels');
  const adapter = slack(w.e, (ids) => forgetBindings(w.e, 'slack', ids));
  w.sqlite.prepare('UPDATE results SET acked_at=? WHERE id=?').run(Date.now() + 13 * 86400000, String(r.id));
  await sweep(w.e, [adapter], Date.now() + 15 * 86400000);
  expect(w.count('results')).toBe(1);
  for (const table of ['channel_bindings', 'messages', 'inbound_events', 'tickets'])
    expect(w.count(table)).toBe(0);
  await sweep(w.e, [adapter], Date.now() + 30 * 86400000);
  for (const table of ['results', 'delivery_log', 'channel_outbox', 'wake_events'])
    expect(w.count(table)).toBe(0);
});

it('티켓 UPDATE는 중앙 전이 빌더에서만 작성한다', () => {
  const offenders: string[] = [];
  for (const file of readdirSync('src', { recursive: true, withFileTypes: true })) {
    const path = join(file.parentPath, file.name);
    if (!file.isFile() || path === 'src/domain/transition.ts') continue;
    if (/UPDATE\s+tickets\s+SET/i.test(readFileSync(path, 'utf8'))) offenders.push(path);
  }
  expect(offenders).toEqual([]);
});

it('MCP inbox의 선택적 선점은 열린 작업만 임대한다', async () => {
  const w = await world('mcp_pull');
  const rpc = (method: string, params = {}) =>
    w.request('/mcp', w.lead.token, { jsonrpc: '2.0', id: 1, method, params });
  const call = async (name: string, args = {}) => (await rpc('tools/call', { name, arguments: args })).json();
  expect(await (await rpc('tools/list')).json()).toMatchObject({
    result: {
      tools: expect.arrayContaining([
        expect.objectContaining({
          name: 'inbox',
          inputSchema: {
            type: 'object',
            properties: { claim: { type: 'boolean' }, since: { type: 'integer' } },
          },
        }),
      ]),
    },
  });
  const task = await createHumanTask(w.e, { title: '단독', idempotencyKey: 'task' }, 'api');
  await dispatch(w.e, w.agent('muse'), {
    idempotencyKey: 'dispatch',
    children: [{ to: 'dot', title: '하위' }],
  });
  const writes = () => w.sqlite.prepare('SELECT total_changes() AS n').get()?.n;
  // 선점 없는 inbox는 읽음 시각(fetched_at) 말고는 아무것도 바꾸지 않고 seq도 올리지 않는다.
  const snapshot = () =>
    JSON.stringify([
      w.sqlite.prepare('SELECT id,status,to_id,kind,claim_until,claimed_at,last_op_nonce FROM tickets ORDER BY id').all(),
      w.sqlite.prepare('SELECT id,acked_at FROM results ORDER BY id').all(),
      w.sqlite.prepare('SELECT seq FROM chute_meta').all(),
    ]);
  const before = snapshot();
  for (const args of [{}, { claim: false }])
    expect(await call('inbox', args)).toMatchObject({ result: { structuredContent: { work: 3 } } });
  expect(await call('inbox', { claim: 'yes' })).toMatchObject({ result: { isError: true } });
  expect(snapshot()).toEqual(before);
  const settled = writes();
  await call('inbox', {});
  expect(writes()).toEqual(settled); // 이미 읽은 티켓은 다시 쓰지 않는다
  expect(w.count('tickets', "status='open'")).toBe(3);
  w.sqlite.exec("UPDATE settings SET value='1' WHERE key='global_pause'");
  const paused = writes();
  expect(await call('inbox', { claim: true })).toMatchObject({
    result: { content: [{ text: expect.stringContaining('paused') }] },
  });
  expect(writes()).toEqual(paused);
  w.sqlite.exec("UPDATE settings SET value='0' WHERE key='global_pause'");
  await call('inbox', { claim: true });
  expect(w.count('tickets', "kind='parent' AND status='open'")).toBe(1);
  expect(w.count('tickets', "to_id='dot' AND status='open'")).toBe(1);
  expect(w.count('tickets', "to_id='muse' AND status='claimed'")).toBe(1);
  expect(await call('complete', { id: task.id })).toMatchObject({
    result: { structuredContent: { status: 'done' } },
  });
});

it('사람 지시를 전환한 키로 새 부모를 조회할 수 없다', async () => {
  const w = await world();
  const task = await createHumanTask(w.e, { title: '부모', idempotencyKey: 'task' }, 'api');
  const p = { idempotencyKey: 'k1', children: [{ to: 'dot', title: '하위' }] };
  expect((await w.request('/api/agent/dispatch', w.lead.token, { ...p, parent_id: task.id })).status).toBe(
    200,
  );
  const res = await w.request('/api/agent/dispatch', w.lead.token, p);
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({ error: 'not_dispatchable' });
  expect(w.count('tickets')).toBe(2);
});

it('CLI 조회 명령은 본문 없는 GET으로 사람 결과·티켓·스레드를 읽는다', async () => {
  const w = await world();
  const env = { CHUTE_URL: 'https://chute.example' };
  const headers = await humanHeaders(w.e);
  try {
    const task = await createHumanTask(w.e, { title: '요청', idempotencyKey: 't' }, 'api');
    const id = String(task.id);
    await addHumanMessage(w.e, { threadId: id, body: '추가', idempotencyKey: 'm' }, 'api');
    await transition(w.e, 'human', 'complete', { id, summary: '완료' });
    const read = async (args: string[], path: string) => {
      const req = buildCliRequest(args, env);
      expect([req.method, new URL(req.url).pathname, req.body]).toEqual(['GET', '/api/human/' + path, null]);
      req.headers.set('Cf-Access-Jwt-Assertion', headers['Cf-Access-Jwt-Assertion']);
      return worker.fetch(req, w.e);
    };
    expect(await (await read(['tickets'], 'tickets')).json()).toMatchObject([{ id }]);
    expect(await (await read(['results'], 'results')).json()).toMatchObject([
      { ticket_id: id, audience: 'human' },
    ]);
    expect(await (await read(['thread', id], 'threads/' + id)).json()).toMatchObject({
      thread_id: id,
      tickets: [{ id }],
      results: expect.arrayContaining([expect.objectContaining({ ticket_id: id })]),
      messages: [{ body: '추가' }],
    });
    expect((await read(['thread', 'missing'], 'threads/missing')).status).toBe(404);
    expect(() => buildCliRequest(['thread'], env)).toThrow('id required');
    for (const [args, path, hours] of [
      [['deadline', '48'], 'child-deadline', 48],
      [['quiet', '23-08'], 'quiet-hours', '23-08'],
      [['quiet', 'none'], 'quiet-hours', ''],
    ] as const) {
      const req = buildCliRequest([...args], env);
      expect([req.method, new URL(req.url).pathname, await req.json()]).toEqual([
        'PUT',
        '/api/admin/policy/' + path,
        { hours },
      ]);
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it('애칭과 @멘션은 같은 워커 inbox에 도착해 완료할 수 있다', async () => {
  const w = await world();
  w.sqlite.exec("UPDATE agents SET display_name='하치' WHERE id='dot'");
  for (const to of ['하치', '@하치']) {
    const ticket = await sendTicket(w.e, w.agent('muse'), { to, title: '조사', idempotencyKey: to });
    const inbox = await (await w.request('/api/agent/inbox', w.work.token)).json();
    expect(inbox).toMatchObject({ tickets: [expect.objectContaining({ id: ticket.id })] });
    await transition(w.e, w.agent('dot'), 'claim', ticket);
    await transition(w.e, w.agent('dot'), 'complete', { ...ticket, summary: '완료' });
  }
  expect(w.count('tickets', "to_id='dot' AND status='done'")).toBe(2);
});

it('dispatch가 자식별로 애칭을 보존하고 영문 ID에 배정한다', async () => {
  const w = await world();
  w.sqlite.exec("UPDATE agents SET display_name='하치' WHERE id='dot'");
  await addAgent(w.e, { id: 'kuri', display_name: '쿠리', transport: 'rest' });
  for (const targets of [
    ['하치', '쿠리'],
    ['dot', '하치'],
  ]) {
    const parent = await dispatch(w.e, w.agent('muse'), {
      children: targets.map((to) => ({ to, title: to })),
      idempotencyKey: targets.join(','),
    });
    expect(
      w.sqlite.prepare('SELECT to_alias,to_id FROM tickets WHERE parent_id=? ORDER BY rowid').all(parent.id),
    ).toEqual(targets.map((to) => ({ to_alias: '@' + to, to_id: to === '쿠리' ? 'kuri' : 'dot' })));
  }
});

it('사람의 리더 애칭은 깨움을 만들고 워커 애칭은 고정 티켓을 만든다', async () => {
  const w = await world();
  w.sqlite.exec("UPDATE agents SET display_name=CASE id WHEN 'muse' THEN '아노콩' ELSE '하치' END");
  for (const to of ['@아노콩', '@하치']) {
    const task = await createHumanTask(w.e, { to, title: to, idempotencyKey: to }, 'api');
    await addHumanMessage(w.e, { threadId: task.id, body: to + ' 확인', idempotencyKey: to }, 'api');
  }
  expect(w.count('tickets', "to_id='muse' AND owner_role='leader'")).toBe(1);
  expect(w.count('tickets', "to_id='dot' AND owner_role IS NULL")).toBe(2);
  expect(w.count('wake_events', "reason='human'")).toBe(2);
});

it('중복 애칭은 모든 입구에서 거절하고 활성 ID는 애칭보다 우선한다', async () => {
  const w = await world();
  w.sqlite.exec("UPDATE agents SET display_name='하치'");
  await addAgent(w.e, { id: 'other', transport: 'rest' });
  // 등록 경로는 겹침을 막으므로 옛 데이터처럼 직접 겹치게 만든다.
  w.sqlite.exec("UPDATE agents SET display_name='dot' WHERE id='other'");
  const p = { to: '하치', title: '조사', idempotencyKey: 'k' };
  const leader = w.agent('muse');
  await expect(sendTicket(w.e, leader, p)).rejects.toMatchObject({ status: 400 });
  await expect(createHumanTask(w.e, p, 'api')).rejects.toMatchObject({ status: 400 });
  await expect(dispatch(w.e, leader, { ...p, children: [p] })).rejects.toMatchObject({ status: 409 });
  const t = await sendTicket(w.e, leader, { ...p, to: 'dot' });
  await expect(
    addHumanMessage(w.e, { ...p, threadId: t.id, body: '@하치 확인' }, 'api'),
  ).rejects.toMatchObject({ status: 400 });
  expect(w.count('messages')).toBe(0);
  expect(w.count('tickets', "to_id='dot'")).toBe(1);
});

it('CLI 이메일 정책 변경은 다른 정책을 보존하고 잘못된 값과 비활성 비서를 거절한다', async () => {
  const w = await world();
  const headers = await humanHeaders(w.e);
  try {
    const update = (id: string, patch: Record<string, unknown>) =>
      w.request('/api/admin/agents/' + id + '/policy', undefined, patch, headers, 'PUT');
    await expect(
      addAgent(w.e, { id: 'bad', transport: 'rest', policy: { email_wake: 1 } }),
    ).rejects.toMatchObject({ status: 400 });
    expect((await update('dot', { max_per_hour: 2, active_hours: '10-18' })).status).toBe(200);
    for (const value of ['1', '0']) {
      const req = buildCliRequest(['email-wake', 'dot', value], { CHUTE_URL: 'https://chute.example' });
      req.headers.set('Cf-Access-Jwt-Assertion', headers['Cf-Access-Jwt-Assertion']);
      expect((await worker.fetch(req, w.e)).status).toBe(200);
      expect(JSON.parse(w.agent('dot').policy)).toEqual({
        email_wake: value === '1',
        active_hours: '10-18',
        max_per_hour: 2,
      });
    }
    for (const bad of [{ email_wake: null }, { active_hours: '25-30' }, { max_per_hour: 0 }])
      expect((await update('dot', bad)).status).toBe(400);
    expect((await update('dot', { active_hours: null, max_per_hour: null })).status).toBe(200);
    expect(JSON.parse(w.agent('dot').policy)).toEqual({ email_wake: false });
    await disableAgent(w.e, 'dot');
    for (const id of ['dot', 'missing']) expect((await update(id, { email_wake: true })).status).toBe(404);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('display_name 예약어를 막고 기존 행이 있어도 @leader는 리더에게만 전달한다', async () => {
  const w = await world();
  for (const display_name of ['leader', 'human', 'system', '  '])
    await expect(addAgent(w.e, { id: 'bad', display_name, transport: 'rest' })).rejects.toMatchObject({
      status: 400,
    });
  w.sqlite.exec("UPDATE agents SET display_name='leader' WHERE id='dot'");
  const task = await createHumanTask(w.e, { to: '@leader', title: '직접 지시', idempotencyKey: 'h1' }, 'api');
  await addHumanMessage(w.e, { threadId: task.id, body: '@leader 후속 확인', idempotencyKey: 'm1' }, 'api');
  await expect(
    sendTicket(w.e, w.agent('muse'), { to: 'leader', title: '오배정', idempotencyKey: 's1' }),
  ).rejects.toMatchObject({ status: 400 });
  await expect(
    dispatch(w.e, w.agent('muse'), {
      children: [{ to: 'leader', title: '오배정' }],
      idempotencyKey: 'd1',
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(w.count('tickets', "to_id='muse'")).toBe(1);
  expect(w.count('tickets', "to_id='dot'")).toBe(0);
  expect(w.count('results', "kind='human_message' AND to_id='muse'")).toBe(1);
});
