import { it, expect, vi, afterEach } from 'vitest';
import { world } from './helpers/world';
import { humanHeaders } from './helpers/access';
import { addHumanToken } from '../src/domain/human-tokens';
import { sha256Hex } from '../src/core/crypto';

afterEach(() => vi.unstubAllGlobals());

it('human_app 토큰은 명시적으로 허용된 앱 경로를 연다', async () => {
  const w = await world();
  const app = await addHumanToken(w.e, { id: 'agent-chat', label: '에이전트 채팅앱' });
  expect(app.scope).toBe('human_app');
  // 원문 토큰은 저장되지 않고 해시만 남는다
  const row = w.sqlite.prepare('SELECT * FROM human_tokens WHERE id=?').get('agent-chat') as any;
  expect(row.token_hash).toBe(await sha256Hex(app.token));
  expect(JSON.stringify(row)).not.toContain(app.token);

  const created = await w.request('/api/app/tickets', app.token, {
    to: '@dot',
    title: '앱에서 보낸 지시',
    idempotencyKey: 'app-1',
  });
  expect(created.status).toBe(200);
  const { id } = await created.json<any>();

  const msg = await w.request('/api/app/messages', app.token, {
    threadId: id,
    body: '후속 메시지',
    idempotencyKey: 'app-2',
  });
  expect(msg.status).toBe(200);

  expect((await w.request('/api/app/results', app.token)).status).toBe(200);
  const thread = await w.request('/api/app/threads/' + id, app.token);
  expect(thread.status).toBe(200);
  expect((await thread.json<any>()).tickets).toHaveLength(1);
});

it('human_app 토큰은 관리자·OAuth·에이전트 경로를 열지 못한다', async () => {
  const w = await world();
  const app = await addHumanToken(w.e, { id: 'agent-chat' });
  for (const [path, data] of [
    ['/api/admin/agents', undefined],
    ['/api/admin/agents', { id: 'evil', transport: 'rest' }],
    ['/api/admin/human-tokens', { id: 'evil' }],
    ['/api/admin/human-tokens/agent-chat/disable', {}],
    ['/api/admin/human-tokens/agent-chat/token', {}],
    ['/oauth/authorize', undefined],
    ['/api/agent/inbox', undefined],
    ['/api/agent/tickets', { title: 'x' }],
    ['/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }],
    ['/api/human/tickets', undefined],
    ['/api/human/tickets', { title: 'x', idempotencyKey: 'k' }],
    ['/api/human/messages', { threadId: 'x', body: 'x', idempotencyKey: 'k' }],
    ['/api/human/results', undefined],
    ['/api/admin/human-tokens', undefined],
    ['/guide/dot', undefined],
  ] as const)
    expect((await w.request(path, app.token, data)).status, path).toBe(403);
  // 취소·종료도 허용 목록에 없다
  const created = await w.request('/api/app/tickets', app.token, {
    to: '@dot',
    title: '지시',
    idempotencyKey: 'app-1',
  });
  const { id } = await created.json<any>();
  expect((await w.request(`/api/human/tickets/${id}/cancel`, app.token, {})).status).toBe(403);
  expect((await w.request(`/api/human/tickets/${id}/close`, app.token, {})).status).toBe(403);
});

it('에이전트 토큰은 human·app 경로를 열지 못하고, Access 경로는 그대로다', async () => {
  const w = await world();
  expect((await w.request('/api/human/results', w.lead.token)).status).toBe(401);
  expect((await w.request('/api/app/results', w.lead.token)).status).toBe(401);
  expect(
    (await w.request('/api/human/tickets', w.work.token, { title: 'x', idempotencyKey: 'k' }))
      .status,
  ).toBe(401);
  const headers = await humanHeaders(w.e);
  expect((await w.request('/api/human/results', undefined, undefined, headers)).status).toBe(200);
  expect((await w.request('/api/admin/agents', undefined, undefined, headers)).status).toBe(200);
});

it('발급·회전·폐기는 관리자(Access) 경로로만 된다', async () => {
  const w = await world();
  const headers = await humanHeaders(w.e);
  const issued = await w.request('/api/admin/human-tokens', undefined, { id: 'agent-chat' }, headers);
  expect(issued.status).toBe(200);
  const { token } = await issued.json<any>();
  expect((await w.request('/api/app/results', token)).status).toBe(200);
  // 중복 발급 거부
  expect(
    (await w.request('/api/admin/human-tokens', undefined, { id: 'agent-chat' }, headers)).status,
  ).toBe(409);

  const rotated = await w.request(
    '/api/admin/human-tokens/agent-chat/token',
    undefined,
    {},
    headers,
  );
  const { token: next } = await rotated.json<any>();
  expect(next).not.toBe(token);
  expect((await w.request('/api/app/results', token)).status).toBe(401);
  expect((await w.request('/api/app/results', next)).status).toBe(200);

  expect(
    (await w.request('/api/admin/human-tokens/agent-chat/disable', undefined, {}, headers)).status,
  ).toBe(200);
  expect((await w.request('/api/app/results', next)).status).toBe(401);
});

it('앱 토큰으로 쓴 행에는 출처가 남고, 일시정지가 적용된다', async () => {
  const w = await world();
  const app = await addHumanToken(w.e, { id: 'agent-chat' });
  const created = await w.request('/api/app/tickets', app.token, {
    to: '@leader',
    title: '앱 지시',
    idempotencyKey: 'app-src-1',
  });
  const { id } = await created.json<any>();
  await w.request('/api/app/messages', app.token, {
    threadId: id,
    body: '@dot 후속',
    idempotencyKey: 'app-src-2',
  });
  const sources = (table: string) =>
    (w.sqlite.prepare(`SELECT DISTINCT source FROM ${table} WHERE source IS NOT NULL`).all() as any[]).map(
      (r) => r.source,
    );
  expect(sources('tickets')).toEqual(['app:agent-chat']);
  expect(sources('messages')).toEqual(['app:agent-chat']);
  expect(sources('results')).toEqual(['app:agent-chat']);

  w.sqlite.exec("UPDATE settings SET value='1' WHERE key='global_pause'");
  expect(
    (await w.request('/api/app/tickets', app.token, { title: 'x', idempotencyKey: 'app-pause' }))
      .status,
  ).toBe(423);
  expect(
    (
      await w.request('/api/app/messages', app.token, {
        threadId: id,
        body: 'x',
        idempotencyKey: 'app-pause-2',
      })
    ).status,
  ).toBe(423);
  // 읽기는 일시정지 중에도 된다
  expect((await w.request('/api/app/results', app.token)).status).toBe(200);
});

it('관리자 목록 조회는 해시를 내보내지 않는다', async () => {
  const w = await world();
  const headers = await humanHeaders(w.e);
  await addHumanToken(w.e, { id: 'agent-chat', label: '에이전트 채팅앱' });
  const res = await w.request('/api/admin/human-tokens', undefined, undefined, headers);
  expect(res.status).toBe(200);
  const list = await res.json<any[]>();
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({ id: 'agent-chat', label: '에이전트 채팅앱', scope: 'human_app', enabled: 1 });
  expect(JSON.stringify(list)).not.toContain('token_hash');
});

it('human_tokens 표가 없어도 에이전트 인증은 죽지 않는다', async () => {
  const w = await world();
  w.sqlite.exec('DROP TABLE human_tokens');
  expect((await w.request('/api/agent/inbox', w.work.token)).status).toBe(200);
  expect((await w.request('/api/agent/inbox', 'no-such-token')).status).toBe(401);
  expect((await w.request('/api/app/results', 'no-such-token')).status).toBe(401);
});

it('0003 마이그레이션은 human_tokens 표가 없으면 만들고 source 칸은 건드리지 않는다', async () => {
  const w = await world();
  const { readFileSync } = await import('node:fs');
  w.sqlite.exec('DROP TABLE human_tokens');
  w.sqlite.exec(readFileSync('migrations/0003_human_tokens.sql', 'utf8'));
  const cols = (t: string) =>
    (w.sqlite.prepare(`PRAGMA table_info(${t})`).all() as any[]).map((r) => r.name);
  expect(cols('tickets').filter((c) => c === 'source')).toHaveLength(1);
  expect(cols('results').filter((c) => c === 'source')).toHaveLength(1);
  expect(cols('human_tokens')).toContain('token_hash');
});

it('앱 idempotencyKey는 출처별로 분리되고, 같은 앱 재시도는 기존 ID를 받는다', async () => {
  const w = await world();
  const app1 = await addHumanToken(w.e, { id: 'app-one' });
  const app2 = await addHumanToken(w.e, { id: 'app-two' });
  const send = (token: string) =>
    w.request('/api/app/tickets', token, { to: '@dot', title: '지시', idempotencyKey: '1' });
  const first = await send(app1.token);
  expect(first.headers.get('cache-control')).toBe('no-store');
  const { id: id1 } = await first.json<any>();
  // 다른 앱이 같은 키를 보내도 별도로 저장된다
  const { id: id2 } = await (await send(app2.token)).json<any>();
  expect(id2).not.toBe(id1);
  // 같은 앱 재시도는 기존 ID
  const { id: retry } = await (await send(app1.token)).json<any>();
  expect(retry).toBe(id1);
  // 메시지 키도 출처별로 분리된다
  const msg = (token: string, threadId: string) =>
    w.request('/api/app/messages', token, { threadId, body: '후속', idempotencyKey: '1' });
  expect((await msg(app1.token, id1)).status).toBe(200);
  expect((await msg(app2.token, id2)).status).toBe(200);
  // 누락 키는 지금처럼 400
  expect(
    (await w.request('/api/app/tickets', app1.token, { to: '@dot', title: 'x' })).status,
  ).toBe(400);
  // GET 성공 응답에도 no-store
  const results = await w.request('/api/app/results', app1.token);
  expect(results.headers.get('cache-control')).toBe('no-store');
});

it('앱 작업 피드는 리더가 시킨 티켓의 상태와 결과까지 보여준다', async () => {
  const w = await world();
  const app = await addHumanToken(w.e, { id: 'agent-chat' });
  // 리더가 워커에게 직접 시킨 티켓 (앱이 보낸 건이 아님)
  const created = await w.request('/api/agent/tickets', w.lead.token, {
    to: 'dot',
    title: '리더가 시킨 일',
    body: '조사해줘',
    idempotencyKey: 'leader-1',
  });
  expect(created.status).toBe(200);
  const { id } = await created.json<any>();

  // 완료 전: 대기 상태로 보이고 결과는 없다
  let feed = await (await w.request('/api/app/work', app.token)).json<any[]>();
  let item = feed.find((t) => t.id === id);
  expect(item).toMatchObject({
    from_id: 'muse',
    to_id: 'dot',
    created_author_type: 'agent',
    created_trust: 'agent_report',
    title: '리더가 시킨 일',
    result: null,
  });
  expect(item.status).toBe('open');
  // 내부 키는 내보내지 않는다
  expect(JSON.stringify(item)).not.toContain('idem_key');
  expect(JSON.stringify(item)).not.toContain('dispatch_key');

  // 워커가 claim 후 complete
  expect((await w.request('/api/agent/claim', w.work.token, { id })).status).toBe(200);
  expect(
    (await w.request('/api/agent/complete', w.work.token, { id, summary: '끝났어', detail: '상세 결과' }))
      .status,
  ).toBe(200);

  feed = await (await w.request('/api/app/work', app.token)).json<any[]>();
  item = feed.find((t) => t.id === id);
  expect(item.status).toBe('done');
  expect(item.result).toMatchObject({
    outcome: 'done',
    summary: '끝났어',
    detail: '상세 결과',
    author_id: 'dot',
    author_type: 'agent',
    trust: 'agent_report',
  });

  // 앱이 보낸 티켓도 같은 피드에 함께 보인다
  const mine = await w.request('/api/app/tickets', app.token, {
    to: '@dot',
    title: '앱에서 보낸 일',
    idempotencyKey: 'app-work-1',
  });
  const { id: mineId } = await mine.json<any>();
  feed = await (await w.request('/api/app/work', app.token)).json<any[]>();
  expect(feed.map((t) => t.id)).toContain(mineId);
  expect(feed.find((t) => t.id === mineId)).toMatchObject({
    created_author_type: 'human',
    created_trust: 'human_direct',
  });

  // 읽기 전용: 쓰기 메서드는 열리지 않고, 에이전트 토큰·무토큰도 못 읽는다
  expect((await w.request('/api/app/work', app.token, { title: 'x' })).status).toBe(404);
  expect((await w.request('/api/app/work', w.lead.token)).status).toBe(401);
  expect((await w.request('/api/app/work')).status).toBe(401);
  // 일시정지 중에도 읽기는 된다
  w.sqlite.exec("UPDATE settings SET value='1' WHERE key='global_pause'");
  expect((await w.request('/api/app/work', app.token)).status).toBe(200);
});
