import { expect, it, vi } from 'vitest';
import { world } from './helpers/world';
import { addHumanMessage, createHumanTask, sendTicket } from '../src/domain/tickets';
import { addAgent, disableAgent, setLeader, setLeaderEligibility } from '../src/domain/agents';
import { addHumanToken } from '../src/domain/human-tokens';
import { humanView } from '../src/domain/human';
import { getTicket } from '../src/domain/results';
import { cardView } from '../src/domain/cards';
import { sweep } from '../src/domain/cron';

type W = Awaited<ReturnType<typeof world>>;
const seqOf = (w: W) => Number(w.sqlite.prepare('SELECT seq FROM chute_meta WHERE id=1').get()?.seq);
const agentCall = async (w: W, token: string, path: string, data?: Record<string, unknown>) =>
  (await w.request('/api/agent/' + path, token, data)).json<any>();
const human = async (w: W, key: string, to = 'dot') =>
  (await createHumanTask(w.e, { title: '지시 ' + key, idempotencyKey: key, to }, 'api')) as {
    id: string;
    threadId: string;
  };
const finish = async (w: W, id: string, op = 'complete') => {
  await agentCall(w, w.work.token, 'claim', { id });
  return agentCall(w, w.work.token, op, { id, summary: '끝' });
};
const card = async (w: W, id: string) => getTicket(w.e, w.agent('muse'), id);

it('seq: 결과가 달라지는 쓰기는 올리고 잡담과 읽음 표시는 올리지 않는다', async () => {
  const w = await world();
  let last = seqOf(w);
  const moved = (label: string) => {
    const now = seqOf(w);
    expect(now, label).toBeGreaterThan(last);
    last = now;
  };
  const still = (label: string) => expect(seqOf(w), label).toBe(last);
  const task = await human(w, 't1');
  moved('사람 지시 생성');
  await addHumanMessage(w.e, { idempotencyKey: 'm1', threadId: task.threadId, body: '잡담' }, 'api');
  still('멘션 없는 사람 메시지');
  await agentCall(w, w.work.token, 'inbox');
  expect(w.count('tickets', 'fetched_at IS NOT NULL')).toBe(1);
  still('inbox 읽기(fetched_at 갱신)');
  await agentCall(w, w.work.token, 'claim', { id: task.id });
  moved('claim');
  await agentCall(w, w.work.token, 'complete', { id: task.id, summary: '끝' });
  moved('워커 complete');
  const sent = await sendTicket(w.e, w.agent('muse'), { to: 'dot', title: '카드', idempotencyKey: 'c1' });
  moved('sendTicket');
  await finish(w, sent.id as string);
  moved('리더 카드 complete');
  const inbox = await agentCall(w, w.lead.token, 'inbox');
  await agentCall(w, w.lead.token, 'ack', { ids: inbox.results.map((r: { id: string }) => r.id) });
  moved('리더 ack');
  still('ack 뒤 읽기');
  await agentCall(w, w.lead.token, 'inbox');
  still('리더 inbox 읽기');
});

it('seq: setLeader, disableAgent, sweep 삭제도 올린다', async () => {
  const w = await world();
  const before = seqOf(w);
  await setLeaderEligibility(w.e, 'dot', true);
  await setLeader(w.e, 'dot');
  const afterLeader = seqOf(w);
  expect(afterLeader).toBeGreaterThan(before);
  await addAgent(w.e, { id: 'pickle', transport: 'mcp_pull' });
  const added = seqOf(w);
  await disableAgent(w.e, 'pickle');
  expect(seqOf(w)).toBeGreaterThan(added);

  const s = await world();
  const card1 = await sendTicket(s.e, s.agent('muse'), { to: 'dot', title: '카드', idempotencyKey: 'k' });
  await finish(s, card1.id as string);
  const beforeSweep = seqOf(s);
  await sweep(s.e, [], Date.now() + 15 * 86400000);
  expect(s.count('results')).toBe(0);
  expect(seqOf(s)).toBeGreaterThan(beforeSweep);
});

it('커서: since가 같으면 상세 쿼리 없이 changed:false, 다르면 상세', async () => {
  const w = await world();
  await human(w, 't1');
  // since 없는 기존 호출은 응답 키도, 읽는 쿼리도 예전과 같다(seq를 읽지 않는다).
  const spyLegacy = vi.spyOn(w.e.DB, 'prepare');
  const legacy = await agentCall(w, w.work.token, 'inbox');
  const legacySqls = spyLegacy.mock.calls.map((c) => String(c[0]));
  spyLegacy.mockRestore();
  expect(Object.keys(legacy).sort()).toEqual(['results', 'tickets', 'work']);
  expect(Object.keys(legacy.tickets[0]).sort()).toEqual(['id', 'kind', 'status', 'title', 'trust']);
  expect(legacySqls.some((s) => /chute_meta/.test(s))).toBe(false);
  const first = await agentCall(w, w.work.token, 'inbox?since=0');
  expect(first).toMatchObject({ work: 1, seq: seqOf(w) });
  const seq = first.seq as number;

  const spy = vi.spyOn(w.e.DB, 'prepare');
  const same = await (await w.request('/api/agent/inbox?since=' + seq, w.work.token)).json();
  const sqls = spy.mock.calls.map((c) => String(c[0]));
  spy.mockRestore();
  expect(same).toEqual({ changed: false, seq });
  expect(sqls.some((s) => /tickets|results/i.test(s))).toBe(false);
  expect(sqls.some((s) => /chute_meta/.test(s))).toBe(true);

  await human(w, 't2');
  const changed = await (await w.request('/api/agent/inbox?since=' + seq, w.work.token)).json<any>();
  expect(changed).toMatchObject({ work: 2, seq: seqOf(w) });
  const ahead = await (await w.request('/api/agent/inbox?since=' + (seqOf(w) + 100), w.work.token)).json<any>();
  expect(ahead.work).toBe(2);

  for (const bad of ['abc', '-1', '1.5', '']) {
    const res = await w.request('/api/agent/inbox?since=' + bad, w.work.token);
    expect([res.status, (await res.json<any>()).error]).toEqual([400, 'invalid_since']);
  }
  const mcp = async (since: unknown) =>
    (
      await (
        await w.request('/mcp', w.work.token, {
          jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'inbox', arguments: { since } },
        })
      ).json<any>()
    ).result;
  expect((await mcp(String(seqOf(w)))).structuredContent).toEqual({ changed: false, seq: seqOf(w) });
  expect((await mcp(seqOf(w))).structuredContent).toEqual({ changed: false, seq: seqOf(w) });
  expect((await mcp(-3)).isError).toBe(true);

  // since 없는 빈 응답은 그대로, since가 있으면 seq가 붙는다
  const idle = await world();
  await human(idle, 'x');
  await finish(idle, (await agentCall(idle, idle.work.token, 'inbox')).tickets[0].id);
  expect(await agentCall(idle, idle.work.token, 'inbox')).toEqual({ work: 0 });
  expect(await (await idle.request('/api/agent/inbox?since=0', idle.work.token)).json()).toEqual({
    work: 0,
    seq: seqOf(idle),
  });
});

it('커서: claim=true와 since를 함께 주면 claim이 먼저 실행된다', async () => {
  const w = await world();
  await human(w, 't1');
  const mcp = async (args: Record<string, unknown>) =>
    (
      await (
        await w.request('/mcp', w.work.token, {
          jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'inbox', arguments: args },
        })
      ).json<any>()
    ).result.structuredContent;
  const seq = seqOf(w);
  const res = await mcp({ claim: true, since: seq });
  expect(w.count('tickets', "status='claimed' AND claimed_at IS NOT NULL")).toBe(1);
  expect(res).toMatchObject({ work: 1, seq: seqOf(w) });
  expect(seqOf(w)).toBeGreaterThan(seq);
  expect(await mcp({ claim: true, since: seqOf(w) })).toEqual({ changed: false, seq: seqOf(w) });
});

it('멱등: 같은 근거 지시와 같은 담당의 열린 카드는 하나', async () => {
  const w = await world();
  await addAgent(w.e, { id: 'pickle', transport: 'mcp_pull' });
  const root = await human(w, 'root', 'leader');
  const send = (key: string, extra: Record<string, unknown> = {}) =>
    sendTicket(w.e, w.agent('muse'), {
      to: 'dot', title: '카드', idempotencyKey: key, source_ticket_id: root.id, ...extra,
    });
  const first = await send('a');
  expect(first).toEqual({ id: expect.any(String) });
  const dup = await send('b');
  expect(dup).toEqual({ id: first.id, duplicate: true });
  expect(await send('a')).toEqual({ id: first.id });
  expect(w.count('tickets', `source_ticket_id='${root.id}'`)).toBe(1);
  expect(w.sqlite.prepare('SELECT thread_id FROM tickets WHERE id=?').get(first.id as string)?.thread_id).toBe(
    root.threadId,
  );

  const other = await sendTicket(w.e, w.agent('muse'), {
    to: 'pickle', title: '카드', idempotencyKey: 'p', source_ticket_id: root.id,
  });
  expect(other.id).not.toBe(first.id);
  expect(w.count('tickets', `source_ticket_id='${root.id}'`)).toBe(2);

  await finish(w, first.id as string, 'fail');
  const retry = await send('c');
  expect(retry.id).not.toBe(first.id);
  expect(retry).not.toHaveProperty('duplicate');

  await expect(send('d', { thread_id: 'elsewhere' })).rejects.toMatchObject({ status: 400, message: 'thread_mismatch' });
  await expect(
    sendTicket(w.e, w.agent('muse'), { to: 'dot', title: 'x', idempotencyKey: 'e', thread_id: 'nope' }),
  ).rejects.toMatchObject({ status: 404, message: 'thread_missing' });
  await expect(
    sendTicket(w.e, w.agent('muse'), { to: 'dot', title: 'x', idempotencyKey: 'f', source_ticket_id: 'nope' }),
  ).rejects.toMatchObject({ status: 404 });
  const joined = await sendTicket(w.e, w.agent('muse'), {
    to: 'dot', title: 'x', idempotencyKey: 'g', thread_id: root.threadId,
  });
  expect(w.sqlite.prepare('SELECT thread_id FROM tickets WHERE id=?').get(joined.id as string)?.thread_id).toBe(
    root.threadId,
  );
});

it('ack 전이: sent, fetched, claimed, replied, delivered_to_leader. 사람 카드는 replied에서 끝', async () => {
  const w = await world();
  const sent = (await sendTicket(w.e, w.agent('muse'), { to: 'dot', title: '카드', idempotencyKey: 'c' })).id as string;
  expect(await card(w, sent)).toMatchObject({ ack: 'sent', card_state: 'queued' });
  await agentCall(w, w.work.token, 'inbox');
  expect(await card(w, sent)).toMatchObject({ ack: 'fetched', card_state: 'queued' });
  await agentCall(w, w.work.token, 'claim', { id: sent });
  expect(await card(w, sent)).toMatchObject({ ack: 'claimed', card_state: 'in_progress' });
  await agentCall(w, w.work.token, 'complete', { id: sent, summary: '끝' });
  expect(await card(w, sent)).toMatchObject({ ack: 'replied', card_state: 'done' });
  const inbox = await agentCall(w, w.lead.token, 'inbox');
  await agentCall(w, w.lead.token, 'ack', { ids: inbox.results.map((r: { id: string }) => r.id) });
  expect(await card(w, sent)).toMatchObject({ ack: 'delivered_to_leader', card_state: 'done' });

  const mine = (await human(w, 'h')).id;
  await agentCall(w, w.work.token, 'inbox');
  await finish(w, mine);
  expect(await card(w, mine)).toMatchObject({ ack: 'replied', card_state: 'done' });
  const feed = (await humanView(w.e, 'work', '')) as any[];
  expect(feed.find((t: any) => t.id === mine)).toMatchObject({ ack: 'replied', card_state: 'done' });
});

it('카드 상태: 대기, 진행, 답변 필요, 승인 필요, 완료, 실패와 보류', async () => {
  const w = await world();
  const queued = (await human(w, 'q')).id;
  expect((await card(w, queued)).card_state).toBe('queued');
  await agentCall(w, w.work.token, 'claim', { id: queued });
  expect((await card(w, queued)).card_state).toBe('in_progress');

  const ask = async (id: string, extra: Record<string, unknown>) =>
    agentCall(w, w.work.token, 'reply_to_ticket', { id, body: '질문', idempotencyKey: 'ask-' + id, ...extra });
  await ask(queued, {});
  expect(await card(w, queued)).toMatchObject({ status: 'waiting_for_reply', card_state: 'needs_reply' });

  const approval = (await human(w, 'ap')).id;
  await agentCall(w, w.work.token, 'claim', { id: approval });
  expect((await ask(approval, { ask_type: 'weird' })).error).toBe('invalid_ask_type');
  expect(w.count('ticket_replies')).toBe(1);
  await ask(approval, { ask_type: 'approval' });
  const waiting = await card(w, approval);
  expect(waiting).toMatchObject({ status: 'waiting_for_reply', card_state: 'needs_approval' });
  expect(waiting.messages.find((m: any) => m.kind === 'question')).toMatchObject({ ask_type: 'approval' });
  // 같은 키로 다른 ask_type을 다시 보내면 충돌
  const clash = await w.request('/api/agent/reply_to_ticket', w.work.token, {
    id: approval, body: '질문', idempotencyKey: 'ask-' + approval,
  });
  expect(clash.status).toBe(409);
  // 답변·재개 동작은 그대로(P8)
  const q = waiting.waiting_question_id as string;
  const app = await addHumanToken(w.e, { id: 'app' });
  const answered = await w.request('/api/app/tickets/' + approval + '/reply', app.token, {
    body: '승인', questionId: q, idempotencyKey: 'ans',
  });
  expect(answered.status).toBe(200);
  expect(await card(w, approval)).toMatchObject({ card_state: 'queued', ack: 'claimed' }); // 재개 뒤 다시 열림, 규칙은 open이면 queued

  const done = (await human(w, 'd')).id;
  await finish(w, done);
  expect((await card(w, done)).card_state).toBe('done');
  const failed = (await human(w, 'f')).id;
  await finish(w, failed, 'fail');
  expect((await card(w, failed)).card_state).toBe('failed_or_held');

  const thread = (await humanView(w.e, 'threads', ((await w.sqlite.prepare('SELECT thread_id FROM tickets WHERE id=?').get(done)) as any).thread_id)) as any;
  expect(thread.tickets[0]).toMatchObject({ card_state: 'done', ack: 'replied' });
  const feed = (await humanView(w.e, 'work', '')) as any[];
  expect(feed.find((t: any) => t.id === queued)).toMatchObject({ card_state: 'needs_reply', status: 'waiting_for_reply' });
  expect(feed.find((t: any) => t.id === failed)).toMatchObject({ card_state: 'failed_or_held' });
  expect(feed.find((t: any) => t.id === done)).not.toHaveProperty('idem_key');

  expect(
    cardView({ status: 'open', kind: 'parent', waiting_question_id: null, fetched_at: null, claimed_at: null }, null, null)
      .card_state,
  ).toBe('in_progress');
});

it('report thread_id: 자기 티켓이 있는 스레드면 저장하고 아니면 403', async () => {
  const w = await world();
  const mine = await human(w, 'mine');
  const notMine = await human(w, 'lead', 'leader');
  const report = (key: string, extra: Record<string, unknown> = {}) =>
    w.request('/api/agent/report', w.work.token, { summary: '보고', idempotencyKey: key, ...extra });
  expect((await report('r1', { thread_id: mine.threadId })).status).toBe(200);
  expect(w.count('results', `kind='report' AND thread_id='${mine.threadId}'`)).toBe(1);
  expect(w.count('channel_outbox', `thread_id='${mine.threadId}' AND event_key IN (SELECT 'update:'||id FROM results WHERE kind='report')`)).toBe(1);
  expect((await report('r2', { thread_id: notMine.threadId })).status).toBe(403);
  expect((await report('r3', { thread_id: 'nope' })).status).toBe(403);
  expect(w.count('results', "kind='report'")).toBe(1);
  expect((await report('r4')).status).toBe(200);
  expect(w.count('results', "kind='report' AND thread_id IS NULL")).toBe(1);
});

it('커서: 적용 직후(seq 1) since=0으로 부르면 그 전부터 있던 일을 받는다', async () => {
  const w = await world();
  // 0006 적용 전부터 있던 티켓을 흉내 낸다: 티켓을 만든 뒤 seq를 시작값으로 되돌린다.
  await human(w, 'before-migration');
  w.sqlite.exec('UPDATE chute_meta SET seq=1 WHERE id=1');
  const first = await agentCall(w, w.work.token, 'inbox?since=0');
  expect(first).toMatchObject({ work: 1, seq: 1 });
  expect(await agentCall(w, w.work.token, 'inbox?since=1')).toEqual({ changed: false, seq: 1 });
});

it('get_only: since를 붙여도 기존 텍스트 응답을 그대로 준다', async () => {
  const w = await world();
  const g = await addAgent(w.e, { id: 'tiny', transport: 'get_only' });
  await createHumanTask(w.e, { title: '가벼운 일', idempotencyKey: 'g1', to: 'tiny' }, 'api');
  const plain = await (await w.request('/g/' + g.token + '/inbox')).text();
  const withSince = await (await w.request('/g/' + g.token + '/inbox?since=' + seqOf(w))).text();
  expect(plain).toContain('가벼운 일');
  expect(withSince).toEqual(plain);
});

it('send_ticket 키: 다른 키 중복은 원카드가 닫혀도 같은 카드, 실패 뒤 새 키는 새 카드', async () => {
  const w = await world();
  const root = await human(w, 'root', 'leader');
  const send = (key: string) =>
    sendTicket(w.e, w.agent('muse'), { to: 'dot', title: '카드', idempotencyKey: key, source_ticket_id: root.id });
  const first = await send('A');
  expect(await send('B')).toEqual({ id: first.id, duplicate: true });
  expect(w.count('ticket_send_keys')).toBe(1);
  await finish(w, first.id as string, 'fail');
  expect(await send('B')).toEqual({ id: first.id, duplicate: true });
  expect(await send('A')).toEqual({ id: first.id });
  expect(w.count('tickets', `source_ticket_id='${root.id}'`)).toBe(1);
  const fresh = await send('C');
  expect(fresh.id).not.toBe(first.id);
  expect(fresh).not.toHaveProperty('duplicate');
  expect(w.count('tickets', `source_ticket_id='${root.id}'`)).toBe(2);
});

it('send_ticket 키: 근거가 사라져도 같은 키 재시도는 같은 응답, 새 키는 404', async () => {
  const w = await world();
  const root = await human(w, 'root', 'leader');
  const send = (key: string) =>
    sendTicket(w.e, w.agent('muse'), { to: 'dot', title: '카드', idempotencyKey: key, source_ticket_id: root.id });
  const first = await send('A');
  const dup = await send('B');
  w.sqlite.exec('PRAGMA foreign_keys=OFF');
  w.sqlite.prepare('DELETE FROM results WHERE ticket_id=?').run(root.id);
  w.sqlite.prepare('DELETE FROM tickets WHERE id=?').run(root.id);
  w.sqlite.exec('PRAGMA foreign_keys=ON');
  expect(await send('A')).toEqual({ id: first.id });
  expect(await send('B')).toEqual(dup);
  await expect(send('Z')).rejects.toMatchObject({ status: 404, message: 'not_found' });
  expect(w.count('tickets', `source_ticket_id='${root.id}'`)).toBe(1);
});

it('send_ticket 키: 리더가 바뀐 뒤 옛 리더의 같은 키는 403', async () => {
  const w = await world();
  const root = await human(w, 'root', 'leader');
  const send = (key: string) =>
    sendTicket(w.e, w.agent('muse'), { to: 'dot', title: '카드', idempotencyKey: key, source_ticket_id: root.id });
  await send('A');
  await send('B');
  await addAgent(w.e, { id: 'pickle', transport: 'mcp_pull' });
  await setLeaderEligibility(w.e, 'pickle', true);
  await setLeader(w.e, 'pickle');
  await expect(send('A')).rejects.toMatchObject({ status: 403 });
  await expect(send('B')).rejects.toMatchObject({ status: 403 });
});

it('send_ticket 키: 카드가 sweep으로 지워지면 키 메모도 사라진다', async () => {
  const w = await world();
  const root = await human(w, 'root');
  await finish(w, root.id);
  const send = (key: string) =>
    sendTicket(w.e, w.agent('muse'), { to: 'dot', title: '카드', idempotencyKey: key, source_ticket_id: root.id });
  const first = await send('A');
  await send('B');
  expect(w.count('ticket_send_keys')).toBe(1);
  await finish(w, first.id as string);
  await sweep(w.e, [], Date.now() + 15 * 86400000);
  expect(w.count('tickets')).toBe(0);
  expect(w.count('ticket_send_keys')).toBe(0);
});

it('읽음 표시가 실패해도 inbox는 정상 응답한다', async () => {
  const w = await world();
  await human(w, 't1');
  const prepare = w.e.DB.prepare.bind(w.e.DB);
  const spy = vi.spyOn(w.e.DB, 'prepare').mockImplementation(((sql: string) => {
    if (/SET fetched_at/.test(sql)) throw new Error('boom');
    return prepare(sql);
  }) as typeof w.e.DB.prepare);
  const res = await agentCall(w, w.work.token, 'inbox');
  spy.mockRestore();
  expect(res).toMatchObject({ work: 1 });
  expect(w.count('tickets', 'fetched_at IS NOT NULL')).toBe(0);
});

it('ask_type 생략, ask_type null, askType null은 같은 결과', async () => {
  const w = await world();
  const ids = [(await human(w, 'a')).id, (await human(w, 'b')).id, (await human(w, 'c')).id];
  const extras: Record<string, unknown>[] = [{}, { ask_type: null }, { askType: null }];
  for (const [i, id] of ids.entries()) {
    await agentCall(w, w.work.token, 'claim', { id });
    const res = await w.request('/api/agent/reply_to_ticket', w.work.token, {
      id, body: '질문', idempotencyKey: 'k' + i, ...extras[i],
    });
    expect(res.status).toBe(200);
    expect((await card(w, id)).card_state).toBe('needs_reply');
  }
  expect(w.count('ticket_replies', 'ask_type IS NULL')).toBe(3);
});

it('send_ticket 키: 새 리더가 옛 리더와 같은 키 문자열을 써도 같은 카드를 duplicate로 받는다', async () => {
  const w = await world();
  const root = await human(w, 'root', 'leader');
  const send = (leader: string, key: string) =>
    sendTicket(w.e, w.agent(leader), { to: 'dot', title: '카드', idempotencyKey: key, source_ticket_id: root.id });
  const first = await send('muse', 'src-root-dot');
  await addAgent(w.e, { id: 'pickle', transport: 'mcp_pull' });
  await setLeaderEligibility(w.e, 'pickle', true);
  await setLeader(w.e, 'pickle');
  expect(await send('pickle', 'src-root-dot')).toEqual({ id: first.id, duplicate: true });
  expect(await send('pickle', 'src-root-dot')).toEqual({ id: first.id, duplicate: true });
  expect(w.count('tickets', "source_ticket_id='" + root.id + "'")).toBe(1);
});

it('send_ticket 스레드: 확인 뒤 저장 전에 스레드가 사라지면 사라진 스레드를 쓰지 않고 404', async () => {
  const w = await world();
  const root = await human(w, 'root', 'leader');
  const batch = w.e.DB.batch.bind(w.e.DB);
  w.e.DB.batch = (async (s: D1PreparedStatement[]) => {
    w.sqlite.exec('PRAGMA foreign_keys=OFF');
    w.sqlite.exec("DELETE FROM results; DELETE FROM channel_outbox; DELETE FROM tickets WHERE thread_id='" + root.threadId + "'");
    w.sqlite.exec('PRAGMA foreign_keys=ON');
    w.e.DB.batch = batch;
    return batch(s);
  }) as typeof w.e.DB.batch;
  await expect(
    sendTicket(w.e, w.agent('muse'), { to: 'dot', title: '카드', idempotencyKey: 'k', thread_id: root.threadId }),
  ).rejects.toMatchObject({ status: 404, message: 'thread_missing' });
  expect(w.count('tickets')).toBe(0);
});

it('0006 적용: 적용 전부터 claim을 거친 티켓은 claimed_at이 채워진다', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { readFileSync } = await import('node:fs');
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync('migrations/0001_init.sql', 'utf8'));
  db.exec(readFileSync('migrations/0004_ticket_replies.sql', 'utf8'));
  const row = (id: string, status: string, claimUntil: number | null) =>
    db
      .prepare(
        `INSERT INTO tickets(id,thread_id,kind,from_id,to_id,created_author_type,created_trust,status,title,deadline_at,created_at,claim_until)
        VALUES (?,?,'task','human','w','human','human_direct',?,'t',9e12,1000,?)`,
      )
      .run(id, id, status, claimUntil);
  row('claimed', 'claimed', 2_000_000);
  row('waiting', 'open', null);
  row('plain', 'open', null);
  db.exec("INSERT INTO ticket_replies(id,ticket_id,kind,author_id,source,body,idem_key,created_at) VALUES ('q','waiting','question','w','agent','?','k',1)");
  db.exec("UPDATE tickets SET waiting_question_id='q' WHERE id='waiting'");
  db.exec(readFileSync('migrations/0006_inbox_seq_cards.sql', 'utf8'));
  const at = (id: string) => db.prepare('SELECT claimed_at FROM tickets WHERE id=?').get(id)?.claimed_at;
  expect(at('claimed')).toBe(2_000_000 - 900000);
  expect(at('waiting')).toBe(1000);
  expect(at('plain')).toBeNull();
});

it('sweep: 스레드의 티켓이 만료돼도 남아 있는 보고의 미배달 알림과 스레드 상세는 남는다', async () => {
  const w = await world();
  const task = await human(w, 'expiring');
  await addHumanMessage(w.e, { idempotencyKey: 'chat', threadId: task.threadId, body: '잡담' }, 'api');
  await finish(w, task.id);
  const sent = await w.request('/api/agent/report', w.work.token, {
    summary: '늦은 보고',
    idempotencyKey: 'late',
    thread_id: task.threadId,
  });
  expect(sent.status).toBe(200);
  const reportId = ((await sent.json()) as { id: string }).id;
  // 첫 배달이 실패해 재시도를 기다리는 중이라고 본다. 스레드의 티켓은 보관 기간이 끝났다.
  w.sqlite.exec(`UPDATE channel_outbox SET state='pending',attempts=1 WHERE ref_id='${reportId}'`);
  w.sqlite.exec(`UPDATE tickets SET expires_at=${Date.now() - 1} WHERE thread_id='${task.threadId}'`);
  await sweep(w.e, [], Date.now());
  expect(w.count('tickets', `thread_id='${task.threadId}'`)).toBe(0);
  expect(w.count('results', `id='${reportId}'`)).toBe(1);
  expect(w.count('channel_outbox', `ref_id='${reportId}' AND state='pending'`)).toBe(1);
  const view = (await humanView(w.e, 'threads', task.threadId)) as { results: unknown[] };
  expect(view.results).toHaveLength(1);
});

it('report: 한도를 다 쓴 워커도 남의 스레드면 429가 아니라 403', async () => {
  const w = await world();
  const mine = await human(w, 'mine');
  const notMine = await human(w, 'lead', 'leader');
  w.sqlite.exec(`UPDATE agents SET policy='{"max_per_hour":1}' WHERE id='dot'`);
  const report = (key: string, extra: Record<string, unknown> = {}) =>
    w.request('/api/agent/report', w.work.token, { summary: '보고', idempotencyKey: key, ...extra });
  expect((await report('r1', { thread_id: mine.threadId })).status).toBe(200);
  expect((await report('r2')).status).toBe(429);
  expect((await report('r3', { thread_id: notMine.threadId })).status).toBe(403);
});

it('send_ticket: 같은 키 재시도도 제목이 없으면 예전처럼 400', async () => {
  const w = await world();
  const first = await sendTicket(w.e, w.agent('muse'), { to: 'dot', title: '카드', idempotencyKey: 'k' });
  expect(await sendTicket(w.e, w.agent('muse'), { to: 'dot', title: '카드', idempotencyKey: 'k' })).toEqual(first);
  await expect(sendTicket(w.e, w.agent('muse'), { to: 'dot', idempotencyKey: 'k' })).rejects.toMatchObject({
    status: 400,
    message: 'invalid_title',
  });
});

it('sweep: 배달을 기다리는 알림이 있는 스레드는 Slack 연결을 남기고, 배달 뒤 다음 sweep에서 정리한다', async () => {
  const w = await world();
  const { forgetBindings } = await import('../src/domain/channels');
  const task = await human(w, 'bound');
  w.sqlite.exec(`INSERT INTO channel_bindings VALUES ('${task.threadId}','slack','C1:1.0')`);
  await finish(w, task.id);
  const sent = await w.request('/api/agent/report', w.work.token, { summary: '늦은 보고', idempotencyKey: 'late', thread_id: task.threadId });
  const reportId = ((await sent.json()) as { id: string }).id;
  w.sqlite.exec(`UPDATE channel_outbox SET state='pending' WHERE ref_id='${reportId}'`);
  w.sqlite.exec(`UPDATE tickets SET expires_at=${Date.now() - 1} WHERE thread_id='${task.threadId}'`);
  await sweep(w.e, [{ forgetThreads: (ids: string[]) => forgetBindings(w.e, 'slack', ids) } as any], Date.now());
  expect(w.count('channel_bindings', `thread_id='${task.threadId}'`)).toBe(1);
  w.sqlite.exec(`UPDATE channel_outbox SET state='delivered' WHERE thread_id='${task.threadId}'`);
  w.sqlite.exec("DELETE FROM settings WHERE key='last_sweep_day'");
  await sweep(w.e, [{ forgetThreads: (ids: string[]) => forgetBindings(w.e, 'slack', ids) } as any], Date.now());
  expect(w.count('channel_bindings', `thread_id='${task.threadId}'`)).toBe(0);
});

it('report: 같은 키를 다른 스레드로 보내면 409, 같은 스레드 재시도는 같은 id', async () => {
  const w = await world();
  const a = await human(w, 'a');
  const b = await human(w, 'b');
  const report = (thread?: string) =>
    w.request('/api/agent/report', w.work.token, { summary: '보고', idempotencyKey: 'same', ...(thread ? { thread_id: thread } : {}) });
  const first = await (await report(a.threadId)).json();
  expect(await (await report(a.threadId)).json()).toEqual(first);
  expect((await report(b.threadId)).status).toBe(409);
  // thread_id를 빼고 재시도하면 기존 연결을 두고 같은 id(예전 클라이언트 호환)
  expect(await (await report()).json()).toEqual(first);
  expect(w.count('results', "kind='report'")).toBe(1);
});

it('report: thread_id 없이 보낸 키에 thread_id를 붙여 재시도하면 409', async () => {
  const w = await world();
  const a = await human(w, 'a');
  const report = (thread?: string) =>
    w.request('/api/agent/report', w.work.token, { summary: '보고', idempotencyKey: 'plain', ...(thread ? { thread_id: thread } : {}) });
  const first = await (await report()).json();
  expect(await (await report()).json()).toEqual(first);
  expect((await report(a.threadId)).status).toBe(409);
  expect(w.count('results', "kind='report' AND thread_id IS NOT NULL")).toBe(0);
});
