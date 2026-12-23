// 계약 강제(C1, C3, D1)를 고정 파일과 별개로 확인한다: 파일은 기록이고 여기는 규칙이다.
import { afterEach, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { world } from './helpers/world';
import { addHumanToken } from '../src/domain/human-tokens';
import { createHumanTask } from '../src/domain/tickets';
import { addAgent } from '../src/domain/agents';
import { human } from '../src/routes/human';
import { CONTRACT_HEADER, CONTRACT_META_KEY, CONTRACT_VERSION, SERVER_VERSION_HEADER, SERVER_VERSION_META_KEY } from '../src/core/contract';

// 헤더가 불변인 응답(redirect)을 만드는 입구를 흉내 낸다: 나머지 요청은 원래 oauth를 쓴다.
vi.mock('../src/domain/oauth', async (original) => {
  const real = await original<typeof import('../src/domain/oauth')>();
  return {
    ...real,
    oauth: (req: Request, e: Parameters<typeof real.oauth>[1]) =>
      new URL(req.url).searchParams.has('probe')
        ? Promise.resolve(Response.redirect('https://client.example/cb', 302))
        : real.oauth(req, e),
  };
});
afterEach(() => vi.unstubAllGlobals());

it('C3: 모든 응답에 계약 버전 헤더가 붙는다(성공, 오류, 불변 헤더 redirect)', async () => {
  const w = await world();
  const header = (res: Response) => res.headers.get(CONTRACT_HEADER);
  expect(header(await w.request('/api/agent/inbox', w.lead.token))).toBe(String(CONTRACT_VERSION));
  expect(header(await w.request('/api/agent/inbox'))).toBe(String(CONTRACT_VERSION));
  expect(header(await w.request('/nothing'))).toBe(String(CONTRACT_VERSION));
  const redirect = await w.request('/.well-known/oauth-protected-resource?probe=1');
  expect(redirect.status).toBe(302);
  expect(redirect.headers.get('location')).toBe('https://client.example/cb');
  expect(header(redirect)).toBe(String(CONTRACT_VERSION));
});

it('V1~V3: 모든 응답에 서버 버전 헤더가 붙고 바인딩이 없으면 dev다', async () => {
  const w = await world();
  const tiny = await addAgent(w.e, { id: 'tiny', transport: 'get_only' });
  const version = (res: Response) => res.headers.get(SERVER_VERSION_HEADER);
  const paths = [
    await w.request('/api/agent/inbox', w.lead.token),
    await w.request('/api/agent/inbox'),
    await w.request('/g/' + tiny.token + '/inbox'),
    await w.request('/mcp', w.work.token, { jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  ];
  expect(paths.map((r) => r.status)).toEqual([200, 401, 200, 200]);
  expect(paths.map(version)).toEqual(['dev', 'dev', 'dev', 'dev']);
  w.e.CF_VERSION_METADATA = { id: 'ver-123', tag: '', timestamp: '2026-12-23T00:00:00Z' };
  expect(version(await w.request('/api/agent/inbox', w.lead.token))).toBe('ver-123');
  expect(version(await w.request('/api/agent/inbox'))).toBe('ver-123');
  expect(version(await w.request('/g/' + tiny.token + '/inbox'))).toBe('ver-123');
  expect(version(await w.request('/nothing'))).toBe('ver-123');
  const init = await w.request('/mcp', w.work.token, {
    jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2026-07-28' },
  });
  expect(version(init)).toBe('ver-123');
  const { result } = await init.json<{ result: { _meta: Record<string, unknown> } }>();
  expect(result._meta[SERVER_VERSION_META_KEY]).toBe('ver-123');
});

it('C3: JSON 바디에는 계약 버전을 넣지 않는다(C4)', async () => {
  const w = await world();
  expect(await (await w.request('/api/agent/inbox', w.lead.token)).json()).toEqual({ work: 0 });
});

it('C3: MCP initialize 결과 _meta에 버전이 있다(두 프로토콜 버전 모두)', async () => {
  const w = await world();
  for (const protocolVersion of ['2025-11-25', '2026-07-28']) {
    const res = await w.request('/mcp', w.work.token, {
      jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion },
    });
    const { result } = await res.json<{ result: { _meta: Record<string, unknown> } }>();
    expect(result._meta).toEqual({ [CONTRACT_META_KEY]: CONTRACT_VERSION, [SERVER_VERSION_META_KEY]: 'dev' });
  }
});

it('C1: 사람 경로는 reply·close·cancel만 받고 모르는 동사는 cancel로 읽지 않는다', async () => {
  const w = await world();
  const task = (await createHumanTask(w.e, { title: '일', idempotencyKey: 'h1', to: 'dot' }, 'api')) as { id: string };
  const post = (action: string) =>
    human(new Request(`https://chute.example/api/human/tickets/${task.id}/${action}`, { method: 'POST', body: '{}' }), w.e);
  await expect(post('frobnicate')).rejects.toMatchObject({ status: 404, message: 'unknown_action' });
  const status = () => w.sqlite.prepare('SELECT status FROM tickets WHERE id=?').get(task.id)?.status;
  expect(status()).toBe('open');
  await post('cancel');
  expect(status()).toBe('cancelled');
  const other = (await createHumanTask(w.e, { title: '다른 일', idempotencyKey: 'h2', to: 'dot' }, 'api')) as { id: string };
  await human(new Request(`https://chute.example/api/human/tickets/${other.id}/close`, { method: 'POST', body: '{}' }), w.e);
  expect(w.sqlite.prepare('SELECT status FROM tickets WHERE id=?').get(other.id)?.status).toBe('done');
});

it('D1: decision은 승인 질문의 답장에서만 받고 기록하며, 생략하면 null이다', async () => {
  const w = await world();
  const app = await addHumanToken(w.e, { id: 'app' });
  const ask = async (key: string, askType?: string) => {
    const created = await (await w.request('/api/app/tickets', app.token, { to: '@dot', title: key, idempotencyKey: key })).json<{ id: string }>();
    await w.request('/api/agent/claim', w.work.token, { id: created.id });
    const q = await (await w.request('/api/agent/reply_to_ticket', w.work.token, {
      id: created.id, body: '질문', idempotencyKey: 'q-' + key, ...(askType ? { ask_type: askType } : {}),
    })).json<{ message_id: string }>();
    return { id: created.id, questionId: q.message_id };
  };
  const reply = (t: { id: string; questionId: string }, key: string, extra: Record<string, unknown> = {}) =>
    w.request(`/api/app/tickets/${t.id}/reply`, app.token, { questionId: t.questionId, body: '답', idempotencyKey: key, ...extra });
  const stored = (id: string) =>
    w.sqlite.prepare("SELECT decision FROM ticket_replies WHERE ticket_id=? AND kind='answer'").get(id)?.decision;

  const approval = await ask('a1', 'approval');
  for (const bad of ['maybe', 'APPROVED', 1, true, {}]) {
    const res = await reply(approval, 'k-bad', { decision: bad });
    expect(res.status, JSON.stringify(bad)).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_decision' });
  }
  expect(w.count('ticket_replies', "kind='answer'")).toBe(0);
  const ok = await reply(approval, 'k1', { decision: 'rejected' });
  expect(ok.status).toBe(200);
  expect(Object.keys(await ok.json<object>()).sort()).toEqual(['id', 'message_id', 'thread_id']);
  expect(stored(approval.id)).toBe('rejected');
  expect((await reply(approval, 'k1', { decision: 'approved' })).status).toBe(409);
  expect((await reply(approval, 'k1')).status).toBe(409);
  expect((await reply(approval, 'k1', { decision: 'rejected' })).status).toBe(200);

  const plain = await ask('a2');
  const refused = await reply(plain, 'k2', { decision: 'approved' });
  expect(refused.status).toBe(400);
  expect(await refused.json()).toEqual({ error: 'invalid_decision' });
  expect((await reply(plain, 'k2', { decision: null })).status).toBe(200);
  expect(stored(plain.id)).toBeNull();

  const legacy = await ask('a3', 'approval');
  expect((await reply(legacy, 'k3')).status).toBe(200);
  expect(stored(legacy.id)).toBeNull();
});

it('D1: 모르는 질문의 decision은 기존 409를 따른다', async () => {
  const w = await world();
  const app = await addHumanToken(w.e, { id: 'app' });
  const created = await (await w.request('/api/app/tickets', app.token, { to: '@dot', title: 't', idempotencyKey: 't' })).json<{ id: string }>();
  const res = await w.request(`/api/app/tickets/${created.id}/reply`, app.token, {
    questionId: 'missing', body: '답', idempotencyKey: 'k', decision: 'approved',
  });
  expect(res.status).toBe(409);
});

it('C3: MCP 도구 안에서 서버 예외가 나면 HTTP 500과 최상위 internal_error가 오고 계약 헤더가 붙는다', async () => {
  const w = await world();
  const real = w.e.DB;
  w.e.DB = {
    prepare: (sql: string) => {
      if (/FROM tickets/.test(sql)) throw new Error('D1 down');
      return real.prepare(sql);
    },
    batch: (s: Parameters<typeof real.batch>[0]) => real.batch(s),
  } as unknown as D1Database;
  const res = await w.request('/mcp', w.work.token, {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_ticket', arguments: { id: 'x' } },
  });
  expect(res.status).toBe(500);
  expect(await res.json()).toEqual({ error: 'internal_error' });
  expect(res.headers.get(CONTRACT_HEADER)).toBe(String(CONTRACT_VERSION));
});

// C6: 계약 문서의 표를 고정 파일과 대조한다. 문서에만 있는 코드와 경로는 시험이 실패한다.
type Step = {
  request?: { method: string; path: string };
  response?: { status: number; body: unknown };
  after?: { card_state?: string; ack?: string; view?: { app?: Record<string, unknown> } };
};
const steps: Step[] = readdirSync('contract/fixtures')
  .filter((f) => f.endsWith('.json'))
  .flatMap((f) => JSON.parse(readFileSync('contract/fixtures/' + f, 'utf8')).steps as Step[]);
const doc = readFileSync('docs/client-contract.md', 'utf8');
const section = (heading: string, deep = false) => {
  const from = doc.indexOf('\n## ' + heading + '\n');
  expect(from, heading + ' 절이 있다').toBeGreaterThan(-1);
  const rest = doc.slice(from + 1);
  const end = rest.search(deep ? /\n## / : /\n##+ /);
  return end < 0 ? rest : rest.slice(0, end);
};
const rows = (heading: string) =>
  section(heading).split('\n').filter((l, i, all) => l.startsWith('|') && l.includes('`') && !all[i + 1]?.startsWith('| ---')).map((l) => l.split('|').slice(1, -1).map((c) => c.trim().replace(/`/g, '')));

it('C6: 오류 코드 표의 (코드, HTTP)는 고정 파일 응답에 실제로 나온다', () => {
  const seen = new Set(
    steps.flatMap((s) => {
      const body = s.response?.body as { error?: string } | undefined;
      return body && typeof body === 'object' && body.error ? [`${body.error} ${s.response!.status}`] : [];
    }),
  );
  const table = rows('오류 응답');
  expect(table.length).toBeGreaterThan(5);
  for (const [code, http] of table) expect(seen.has(`${code} ${http}`), `${code} ${http}`).toBe(true);
});

it('C6: 앱 경로 표는 고정 파일에 나온 경로만 적는다', () => {
  const norm = (p: string) => p.replace(/\?.*/, '').replace(/<[^>]+>/g, '<id>');
  const seen = new Set(steps.filter((s) => s.request).map((s) => `${s.request!.method} ${norm(s.request!.path)}`));
  // GET /api/app/work는 요청이 아니라 after.view.app(그 응답의 항목)으로 기록된다.
  if (steps.some((s) => s.after?.view?.app)) seen.add('GET /api/app/work');
  const table = rows('앱이 쓰는 경로');
  expect(table.length).toBe(5);
  for (const [, call] of table) expect(seen.has(norm(call)), call).toBe(true);
});

it('C6: card_state와 ack 표의 값은 고정 파일에 모두 나온다', () => {
  const states = new Set(steps.map((s) => s.after?.card_state));
  const acks = new Set(steps.map((s) => s.after?.ack));
  for (const [v] of rows('카드 상태 `card_state`')) expect(states.has(v), JSON.stringify(v)).toBe(true);
  for (const [v] of rows('진행 단계 `ack`')) expect(acks.has(v), v).toBe(true);
  expect(rows('카드 상태 `card_state`').length).toBe(6);
  expect(rows('진행 단계 `ack`').length).toBe(5);
});

it('C6: 읽기 응답 필드 목록은 고정 파일의 응답 필드와 같다', () => {
  const fields = (line: string) => [...new Set([...line.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]))];
  const workLine = section('앱이 쓰는 경로', true).split('\n').find((l) => l.includes('항목 필드:'))!;
  const app = steps.find((s) => s.after?.view?.app)!.after!.view!.app!;
  expect(fields(workLine).sort()).toEqual(Object.keys(app).sort());
  const msgLine = section('앱이 쓰는 경로', true).split('\n').find((l) => l.includes('질문과 답 메시지'))!;
  const thread = steps.find((s) => s.request?.path.includes('/api/app/threads/'))!.response!.body as {
    messages: Record<string, unknown>[];
  };
  expect(fields(msgLine).sort()).toEqual(Object.keys(thread.messages.find((m) => m.kind === 'answer')!).sort());
});
