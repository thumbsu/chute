// 사람 읽기 응답: 작업 피드의 범위(S1)와 내부 키 비노출(S2).
import { it, expect, vi, afterEach } from 'vitest';
import { world } from './helpers/world';
import { humanHeaders } from './helpers/access';
import { addHumanToken } from '../src/domain/human-tokens';

afterEach(() => vi.unstubAllGlobals());

async function setup() {
  const w = await world();
  const app = await addHumanToken(w.e, { id: 'screen' });
  const human = await humanHeaders(w.e);
  const make = async (title: string, key: string) =>
    (await (await w.request('/api/app/tickets', app.token, { to: '@dot', title, idempotencyKey: key })).json<any>()) as {
      id: string;
      threadId: string;
    };
  const ask = async (id: string) => {
    expect((await w.request('/api/agent/claim', w.work.token, { id })).status).toBe(200);
    const res = await w.request('/api/agent/reply_to_ticket', w.work.token, { id, body: '어디에?', idempotencyKey: 'q-' + id });
    expect(res.status).toBe(200);
  };
  return { w, app, human, make, ask };
}

it('S1: 답을 기다리는 작업은 최근 50건 밖에 있어도 작업 피드에 한 번씩, 최신순으로 있다', async () => {
  const { w, app, human, make, ask } = await setup();
  const old = await make('오래된 질문', 'old');
  await ask(old.id);
  const plain = await make('오래된 일', 'plain');
  const later: string[] = [];
  for (let i = 0; i < 50; i++) later.push((await make('일 ' + i, 'n' + i)).id);
  await ask(later[49]!); // 최근 50건 안의 대기 질문도 한 번만 나온다
  const list = await (await w.request('/api/human/work', undefined, undefined, human)).json<any[]>();
  expect(list.map((t) => t.id)).toEqual([...later].reverse().concat(old.id));
  expect(list.map((t) => t.id)).not.toContain(plain.id);
  expect(await (await w.request('/api/app/work', app.token)).json()).toEqual(list);
});

it('S2: 사람 읽기 응답에는 내부 키가 없다', async () => {
  const { w, app, human, make, ask } = await setup();
  const t = await make('일', 'k1');
  await ask(t.id);
  const q = (await (await w.request('/api/app/work', app.token)).json<any[]>())[0].waiting_question_id;
  await w.request('/api/app/tickets/' + t.id + '/reply', app.token, { questionId: q, body: '여기', idempotencyKey: 'a1' });
  await w.request('/api/agent/claim', w.work.token, { id: t.id });
  await w.request('/api/agent/complete', w.work.token, { id: t.id, summary: '끝' });
  await w.request('/api/app/messages', app.token, { threadId: t.threadId, body: '메모', idempotencyKey: 'm1' });
  const thread = await (await w.request('/api/app/threads/' + t.threadId, app.token)).json<any>();
  expect([thread.tickets.length, thread.results.length > 0, thread.messages.length > 1]).toEqual([1, true, true]);
  for (const [path, headers, token] of [
    ['/api/app/work', {}, app.token], // 작업 피드 두 줄은 관문을 지나기 전에도 통과한다(열을 골라 읽는다)
    ['/api/human/work', human, undefined],
    ['/api/app/threads/' + t.threadId, {}, app.token],
    ['/api/app/results', {}, app.token],
    ['/api/human/threads/' + t.threadId, human, undefined],
    ['/api/human/tickets', human, undefined],
    ['/api/human/results', human, undefined],
  ] as const) {
    const res = await w.request(path, token, undefined, headers);
    expect(res.status, path).toBe(200);
    const text = await res.text();
    expect(text.length, path).toBeGreaterThan(2);
    for (const key of ['idem_key', 'last_op_nonce', 'dispatch_id', 'dispatch_key']) expect(text, path + ' ' + key).not.toContain('"' + key + '"');
  }
});
