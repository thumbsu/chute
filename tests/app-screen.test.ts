// app.js를 최소 가짜 DOM과 가짜 서버로 실제로 돌린다. 화면 원칙 U1, U5', U7', U8', U9, U10, U11.
import { afterEach, expect, it, vi } from 'vitest';
import { CONTRACT_VERSION } from '../src/core/contract';

class FakeNode {
  parent: FakeElement | null = null;
  get isConnected(): boolean {
    return this.parent?.isConnected ?? false;
  }
  remove() {
    if (!this.parent) return;
    this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }
}
class FakeText extends FakeNode {
  constructor(public textContent: string) {
    super();
  }
}
class FakeElement extends FakeNode {
  children: any[] = [];
  attrs: Record<string, string> = {};
  on: Record<string, (event?: any) => void> = {};
  value = '';
  disabled = false;
  hidden = false;
  constructor(readonly tag: string, readonly root = false) {
    super();
  }
  override get isConnected(): boolean {
    return this.root || (this.parent?.isConnected ?? false);
  }
  setAttribute(name: string, value: string) {
    this.attrs[name] = value;
  }
  addEventListener(name: string, fn: (event?: any) => void) {
    this.on[name] = fn;
  }
  insertBefore(node: FakeNode, ref: FakeNode | null) {
    node.remove();
    node.parent = this;
    this.children.splice(ref ? this.children.indexOf(ref) : this.children.length, 0, node);
  }
  append(...nodes: FakeNode[]) {
    for (const node of nodes) this.insertBefore(node, null);
  }
  replaceChildren(...nodes: (FakeNode | string)[]) {
    for (const child of [...this.children]) child.remove();
    this.append(...nodes.map((n) => (typeof n === 'string' ? new FakeText(n) : n)));
  }
  get textContent(): string {
    return this.children.map((c) => c.textContent).join('');
  }
  set textContent(text: string) {
    this.replaceChildren(new FakeText(text));
  }
  all(): FakeElement[] {
    return this.children.flatMap((c) => (c instanceof FakeElement ? [c, ...c.all()] : []));
  }
}

const tick = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};
function gate() {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { wait, open };
}

const waiting = (threadId: string, questionId = 'q1') => ({
  tickets: [{ id: 'k-' + threadId, title: '일 ' + threadId, card_state: 'needs_reply', waiting_question_id: questionId, ack: 'claimed', created_at: 1 }],
  results: [],
  messages: [{ id: questionId, kind: 'question', author_id: 'dot', body: '어디에?', created_at: 2 }],
});
const closed = (threadId: string) => ({
  ...waiting(threadId),
  tickets: [{ id: 'k-' + threadId, title: '일 ' + threadId, card_state: 'done', waiting_question_id: null, ack: 'replied', created_at: 1 }],
});

// 질문이 닫히고 그 질문의 답(body)이 대화에 있다.
const answered = (threadId: string, body: string, questionId = 'q1') => {
  const thread = closed(threadId);
  return { ...thread, messages: [...thread.messages, { id: 'ans', kind: 'answer', ticket_id: 'k-' + threadId, question_id: questionId, author_id: 'human', body, created_at: 3 }] };
};

// 가짜 서버: threads를 바꾸면 다음 읽기에 반영된다. hold에 문을 걸면 그 요청의 응답이 문이 열릴 때까지 멈춘다.
function server() {
  const s = {
    threads: { a: waiting('a'), b: waiting('b', 'q2') } as Record<string, any>,
    writeStatus: [] as number[], // -1은 응답 유실(네트워크 실패)
    posts: 0,
    gets: [] as string[],
    unlisted: new Set<string>(), // 작업 목록에서만 빠지는 스레드
    readStatus: 200, // 0은 Access 로그인 만료(opaqueredirect)
    threadStatus: null as number | null, // 스레드 읽기만 다른 상태로 답한다
    listStatus: null as number | null, // 목록 읽기만 다른 상태로 답한다
    contract: '1' as string | null,
    hold: {} as { read?: Promise<void>; write?: Promise<void> },
    async fetch(path: string, init: RequestInit) {
      const post = init.method === 'POST';
      if (post) s.posts++;
      else s.gets.push(path);
      const held = post ? s.hold.write : s.hold.read;
      const own = (path.startsWith('/api/human/threads/') ? s.threadStatus : s.listStatus) ?? s.readStatus;
      const status = post ? (s.writeStatus.shift() ?? 200) : own;
      if (held) await held;
      if (status === -1) throw new TypeError('network');
      if (status === 0) return { type: 'opaqueredirect', status: 0, headers: new Headers() } as unknown as Response;
      const headers: Record<string, string> = s.contract === null ? {} : { 'Chute-Contract': s.contract };
      const data =
        status !== 200
          ? { error: status === 409 ? 'question_not_waiting' : 'boom' }
          : post
            ? { id: 'x', threadId: 'b' }
            : path === '/api/human/work'
              ? Object.keys(s.threads).filter((id) => !s.unlisted.has(id)).map((id) => ({ thread_id: id, title: '일 ' + id, card_state: 'queued', ack: 'sent' }))
              : s.threads[path.split('/').pop()!];
      return Response.json(data, { status, headers });
    },
  };
  return s;
}

async function screen(s = server()) {
  vi.resetModules();
  const ids = new Map<string, FakeElement>();
  const $ = (id: string) => {
    if (!ids.has(id)) ids.set(id, new FakeElement('div', true));
    return ids.get(id)!;
  };
  let poll = () => {};
  vi.stubGlobal('Node', FakeNode);
  vi.stubGlobal('document', {
    activeElement: null,
    visibilityState: 'visible',
    getElementById: $,
    createElement: (tag: string) => new FakeElement(tag),
    createTextNode: (text: string) => new FakeText(text),
  });
  vi.stubGlobal('fetch', s.fetch);
  vi.stubGlobal('setInterval', (fn: () => void) => void (poll = fn));
  await import('../public/app/app.js');
  await tick();

  const button = (root: FakeElement, label: string) => root.all().find((n) => n.tag === 'button' && n.textContent.includes(label))!;
  const field = (key: string) => $('detail').all().find((n) => n.attrs['data-key'] === key)!;
  return {
    s,
    $,
    field,
    banner: () => ($('banner').hidden ? '' : $('banner').textContent),
    async open(id: string) {
      button($('work'), '일 ' + id).on.click();
      await tick();
    },
    type(key: string, text: string) {
      field(key).value = text;
      field(key).on.input();
    },
    async press(label: string) {
      button($('detail'), label).on.click();
      await tick();
    },
    async makeTask() {
      $('task-title').value = '새 일';
      $('task-form').on.submit({ preventDefault() {} });
      await tick();
    },
    async poll() {
      poll();
      await tick();
    },
  };
}

afterEach(() => vi.unstubAllGlobals());

const REPLY = 'reply:a:k-a:q1';
const MOVED = '닫힌 질문에 쓰던 글을 메시지 칸으로 옮겼어요.';

it("U5': 다른 칸의 성공은 쓰기 실패 안내를 지우지 않고, 같은 칸의 성공이 지운다", async () => {
  const ui = await screen();
  await ui.open('a');
  ui.s.writeStatus = [500];
  ui.type('msg:a', '안녕');
  await ui.press('보내기');
  expect(ui.banner()).toContain('500');
  await ui.press('답하기'); // 답 칸은 비어 있어 아무것도 보내지 않는다
  ui.type(REPLY, '답');
  await ui.press('답하기');
  expect(ui.banner()).toContain('500');
  await ui.makeTask();
  expect(ui.banner()).toContain('500');
  await ui.open('a');
  await ui.press('보내기');
  expect(ui.banner()).toBe('');
});

const EXPIRED = '로그인이 만료됐어요';
// 로그아웃 상태에서 답 칸(a)이 만료 안내를 받는다. 읽기도 만료라 안내가 남는다.
async function expired() {
  const ui = await screen();
  await ui.open('a');
  ui.s.readStatus = 0;
  ui.s.writeStatus = [0];
  ui.type(REPLY, '답');
  await ui.press('답하기');
  expect(ui.banner()).toContain(EXPIRED);
  return ui;
}

it("U5': 만료 안내는 그 칸이 사라진 뒤 다른 칸의 쓰기가 성공해도 지워진다", async () => {
  const ui = await expired();
  ui.s.readStatus = 200;
  ui.s.hold.read = gate().wait; // 읽기는 끝나지 않는다: 쓰기 성공만으로 지워져야 한다
  await ui.open('b');
  expect(ui.field(REPLY)).toBeUndefined();
  expect(ui.banner()).toContain(EXPIRED);
  await ui.makeTask();
  expect(ui.banner()).toBe('');
});

it("U5': 만료 안내는 목록 읽기 성공만으로도 지워지고, 일반 오류 안내는 남는다", async () => {
  const ui = await screen();
  await ui.open('a');
  ui.s.writeStatus = [500];
  ui.type('msg:a', '안녕');
  await ui.press('보내기');
  ui.s.readStatus = 0;
  ui.s.writeStatus = [0];
  ui.type(REPLY, '답');
  await ui.press('답하기');
  expect(ui.banner()).toContain(EXPIRED);
  ui.s.readStatus = 200;
  ui.s.threadStatus = 500; // 목록만 성공한다
  await ui.poll();
  expect(ui.banner()).not.toContain(EXPIRED);
  expect(ui.banner()).toContain('500');
  ui.s.threadStatus = null;
  await ui.poll();
  await ui.makeTask();
  expect(ui.banner()).toContain('500'); // 메시지 칸의 오류는 그 칸이 소유한다
});

it('U7: 409 뒤 스레드를 읽지 못했으면, 목록 성공이 만료 안내를 지워도 읽었다고 말하지 않는다', async () => {
  const ui = await screen();
  await ui.open('a');
  ui.s.threadStatus = 0;
  ui.s.writeStatus = [409];
  ui.type(REPLY, '답');
  await ui.press('답하기');
  await ui.poll();
  expect(ui.banner()).not.toContain('다시 읽었어요');
});

it('U7: 409 안내는 다시 읽기가 끝난 뒤에 뜨고, 읽지 못했으면 읽었다고 말하지 않는다', async () => {
  const ui = await screen();
  await ui.open('a');
  const read = gate();
  ui.s.hold.read = read.wait;
  ui.s.writeStatus = [409];
  ui.type(REPLY, '답');
  await ui.press('답하기');
  expect(ui.banner()).not.toContain('다시 읽었어요');
  read.open();
  await tick();
  expect(ui.banner()).toContain('최신 내용을 다시 읽었어요');

  ui.s.hold.read = undefined;
  ui.s.writeStatus = [409];
  ui.s.readStatus = 500;
  await ui.press('답하기');
  expect(ui.banner()).toContain('이미 답했거나');
  expect(ui.banner()).not.toContain('다시 읽었어요');
});

it('U7: 일 맡기기의 409 안내도 다시 읽은 뒤 폼 오류 칸에 뜬다', async () => {
  const ui = await screen();
  const read = gate();
  ui.s.hold.read = read.wait;
  ui.s.writeStatus = [409];
  await ui.makeTask();
  expect(ui.$('task-error').hidden).toBe(true);
  read.open();
  await tick();
  expect(ui.$('task-error').textContent).toContain('다시 읽었어요');
});

it("U7': 409 뒤 다시 읽기가 끝나기 전에는 그 단추가 꺼져 있고, 끝나면 켜진다", async () => {
  const ui = await screen();
  await ui.open('a');
  const read = gate();
  ui.s.hold.read = read.wait;
  ui.s.writeStatus = [409];
  ui.type(REPLY, '답');
  await ui.press('답하기');
  const button = () => ui.$('detail').all().find((n) => n.tag === 'button' && n.textContent === '답하기')!;
  expect(button().disabled).toBe(true);
  await ui.press('답하기');
  expect(ui.s.posts).toBe(1);
  read.open();
  await tick();
  expect(button().disabled).toBe(false);
});

it("U7': 409 뒤 다른 스레드로 옮겼으면 다시 읽었다고 말하지 않는다", async () => {
  const ui = await screen();
  await ui.open('a');
  const write = gate();
  ui.s.hold.write = write.wait;
  ui.s.writeStatus = [409];
  ui.type(REPLY, '답');
  await ui.press('답하기');
  await ui.open('b');
  write.open();
  await tick();
  expect(ui.banner()).toContain('그 스레드를 다시 열어 확인하세요');
  expect(ui.banner()).not.toContain('다시 읽었어요');
});

it('U8: 답을 보낸 뒤 더 친 글은 질문이 닫히면 메시지 칸 초안 뒤로 옮긴다', async () => {
  const ui = await screen();
  await ui.open('a');
  ui.type('msg:a', '쓰던 말');
  const write = gate();
  ui.s.hold.write = write.wait;
  ui.type(REPLY, '첫 답');
  await ui.press('답하기');
  ui.type(REPLY, '첫 답 그리고 더');
  ui.s.threads.a = closed('a');
  write.open();
  await tick();
  expect(ui.field(REPLY)).toBeUndefined();
  expect(ui.field('msg:a').value).toBe('쓰던 말\n첫 답 그리고 더');
  expect(ui.banner()).toContain(MOVED);
  await ui.poll();
  expect(ui.field('msg:a').value).toBe('쓰던 말\n첫 답 그리고 더');
});

it('U8: 서버에 간 그대로의 글은 옮기지 않는다(보내는 중에 읽어도, 뒤에 공백만 더해도)', async () => {
  for (const extra of ['', ' \n']) {
    const ui = await screen();
    await ui.open('a');
    const write = gate();
    ui.s.hold.write = write.wait;
    ui.type(REPLY, '첫 답');
    await ui.press('답하기');
    ui.type(REPLY, '첫 답' + extra);
    ui.s.threads.a = answered('a', '첫 답');
    await ui.poll();
    write.open();
    await tick();
    expect(ui.field(REPLY)).toBeUndefined();
    expect(ui.field('msg:a').value).toBe('');
    expect(ui.banner()).not.toContain(MOVED);
  }
});

it('U8: 409로 서버가 받지 않은 답은 옮긴다', async () => {
  const ui = await screen();
  await ui.open('a');
  ui.s.writeStatus = [409];
  ui.type(REPLY, '늦은 답');
  ui.s.threads.a = closed('a');
  await ui.press('답하기');
  expect(ui.field('msg:a').value).toBe('늦은 답');
});

it('U8: IME 조합 중인 답 칸은 칸의 값을 옮기고, 조합 중인 메시지 칸은 조합이 끝난 뒤에 옮긴다', async () => {
  const ui = await screen();
  await ui.open('a');
  const reply = ui.field(REPLY);
  reply.on.compositionstart();
  reply.value = '조합 중ㅇ';
  (globalThis as any).document.activeElement = reply;
  ui.s.threads.a = closed('a');
  await ui.poll();
  expect(ui.field('msg:a').value).toBe('조합 중ㅇ');

  await ui.open('b');
  ui.type('reply:b:k-b:q2', '둘째 답');
  const message = ui.field('msg:b');
  message.on.compositionstart();
  message.value = 'ㅎ';
  message.on.input();
  (globalThis as any).document.activeElement = message;
  ui.s.threads.b = closed('b');
  await ui.poll();
  expect(message.value).toBe('ㅎ');
  message.value = '한';
  message.on.compositionend();
  await ui.poll();
  expect(ui.field('msg:b').value).toBe('한\n둘째 답');
});

it('U8: 다른 스레드를 보는 사이에 닫힌 질문의 글도 돌아오면 옮긴다', async () => {
  const ui = await screen();
  await ui.open('a');
  ui.type(REPLY, '두고 간 답');
  await ui.open('b');
  ui.s.threads.a = closed('a');
  await ui.open('a');
  expect(ui.field('msg:a').value).toBe('두고 간 답');
});

it("U8': 응답이 유실됐어도 서버 대화에 같은 답이 있으면 옮기지 않는다", async () => {
  const ui = await screen();
  await ui.open('a');
  ui.s.writeStatus = [-1];
  ui.s.threads.a = answered('a', '첫 답');
  ui.type(REPLY, '첫 답 ');
  await ui.press('답하기');
  expect(ui.field(REPLY)).toBeUndefined();
  expect(ui.field('msg:a').value).toBe('');
  expect(ui.banner()).not.toContain(MOVED);
});

it("U8': 이유 없이 승인한 뒤 같은 기본 본문을 써 둔 글은 옮기지 않는다", async () => {
  const s = server();
  s.threads.a.tickets[0].card_state = 'needs_approval';
  const ui = await screen(s);
  await ui.open('a');
  const write = gate();
  ui.s.hold.write = write.wait;
  await ui.press('승인');
  ui.type(REPLY, '승인합니다.');
  ui.s.threads.a = answered('a', '승인합니다.');
  write.open();
  await tick();
  expect(ui.field(REPLY)).toBeUndefined();
  expect(ui.field('msg:a').value).toBe('');
});

it("U8': 다른 길로 같은 글이 답해졌으면 지우고, 다른 글이나 다른 질문의 답이면 옮긴다", async () => {
  for (const [thread, moved] of [
    [answered('a', '내 답'), ''],
    [answered('a', '남의 답'), '내 답'],
    [answered('a', '내 답', 'q0'), '내 답'],
  ] as const) {
    const ui = await screen();
    await ui.open('a');
    ui.type(REPLY, '내 답');
    ui.s.threads.a = thread;
    await ui.poll();
    expect(ui.field('msg:a').value).toBe(moved);
  }
});

it('U1: 사라진 칸에 늦게 온 입력과 조합 종료는 초안을 되살리지 않는다', async () => {
  const ui = await screen();
  await ui.open('a');
  const reply = ui.field(REPLY);
  ui.type(REPLY, '두고 간 답');
  const box = reply.parent!;
  const remove = box.remove.bind(box);
  box.remove = () => {
    reply.value = '두고 간 답ㅇ'; // 떼어 내는 순간 조합이 끝난다
    reply.on.compositionend();
    remove();
  };
  ui.s.threads.a = closed('a');
  await ui.poll();
  reply.value = '두고 간 답!';
  reply.on.input();
  await ui.poll();
  expect(ui.field('msg:a').value).toBe('두고 간 답');
});

it("U7': busy가 풀리면 읽기를 기다리지 않고 미룬 초안을 옮긴다", async () => {
  const ui = await screen();
  await ui.open('a');
  ui.type(REPLY, '두고 간 답');
  const write = gate();
  ui.s.hold.write = write.wait;
  ui.type('msg:a', '안녕');
  await ui.press('보내기');
  ui.s.threads.a = closed('a');
  await ui.poll();
  ui.s.hold.read = gate().wait;
  write.open();
  await tick();
  expect(ui.field('msg:a').value).toBe('두고 간 답');
});

const ORPHAN = '보내지 않은 글이 있는 스레드';

it('U10: 목록에서 빠진 스레드에 두고 온 초안은 줄로 보이고, 누르면 열려 메시지 칸으로 옮겨진다', async () => {
  const ui = await screen();
  await ui.open('a');
  ui.type(REPLY, '두고 간 답');
  await ui.open('b');
  expect(ui.$('work').textContent).not.toContain(ORPHAN); // 목록에 있는 동안은 줄이 없다
  ui.s.threads.a = closed('a');
  ui.s.unlisted.add('a');
  await ui.poll();
  const row = ui.$('work').all().find((n) => n.tag === 'button' && n.textContent === ORPHAN)!;
  row.on.click();
  await tick();
  expect(ui.field('msg:a').value).toBe('두고 간 답');
  expect(ui.$('work').textContent).not.toContain(ORPHAN);
});

it('U10: 공백뿐인 초안은 고아 줄을 만들지 않는다', async () => {
  const ui = await screen();
  await ui.open('a');
  ui.type(REPLY, ' \n');
  await ui.open('b');
  ui.s.unlisted.add('a');
  await ui.poll();
  expect(ui.$('work').textContent).not.toContain(ORPHAN);
});

it('U9: 서버의 Chute-Contract가 더 크면 배너에 알리고, 같거나 없으면 알리지 않는다', async () => {
  for (const [header, shown] of [[String(CONTRACT_VERSION + 1), true], [String(CONTRACT_VERSION), false], [null, false]] as const) {
    const s = server();
    s.contract = header;
    const ui = await screen(s);
    expect(ui.banner()).toBe(shown ? `서버가 더 새 버전(v${CONTRACT_VERSION + 1})이에요. 화면을 새로 받아 주세요.` : '');
  }
});

// 입력 사건 없이 칸의 값만 앞서 있는 상태(IME 조합 중)를 만든다.
function compose(ui: Awaited<ReturnType<typeof screen>>, key: string, value: string) {
  const input = ui.field(key);
  input.on.compositionstart();
  input.value = value;
  (globalThis as any).document.activeElement = input;
}

it("U11: 메시지를 보내는 중에 닫힌 답 칸의 조합 중 글자는 전송이 끝나면 메시지 칸으로 옮겨진다", async () => {
  for (const typed of ['', '기존']) {
    const ui = await screen();
    await ui.open('a');
    const write = gate();
    ui.s.hold.write = write.wait;
    ui.type('msg:a', '안녕');
    await ui.press('보내기');
    if (typed) ui.type(REPLY, typed);
    compose(ui, REPLY, typed + 'ㅇ');
    ui.s.threads.a = closed('a');
    await ui.poll();
    expect(ui.field(REPLY)).toBeUndefined();
    write.open();
    await tick();
    expect(ui.field('msg:a').value).toBe(typed + 'ㅇ');
  }
});

it('U11: 답을 보내는 중에 닫힌 답 칸의 조합 중 글자도 메시지 칸으로 옮겨진다', async () => {
  const ui = await screen();
  await ui.open('a');
  const write = gate();
  ui.s.hold.write = write.wait;
  ui.type(REPLY, '첫 답');
  await ui.press('답하기');
  compose(ui, REPLY, '첫 답ㅇ');
  ui.s.threads.a = closed('a');
  await ui.poll();
  write.open();
  await tick();
  expect(ui.field('msg:a').value).toBe('첫 답ㅇ');
});

it('U11: 스레드를 옮기거나 일을 맡겨 칸이 떼일 때 조합 중이던 값이 초안에 남는다', async () => {
  for (const leave of ['open', 'task'] as const) {
    const ui = await screen();
    await ui.open('a');
    ui.type('msg:a', '기존');
    compose(ui, 'msg:a', '기존ㅇ');
    if (leave === 'open') await ui.open('b');
    else await ui.makeTask();
    await ui.open('a');
    expect(ui.field('msg:a').value).toBe('기존ㅇ');
  }
});

it('U10: 일 맡기기로 옮긴 뒤 목록 읽기가 실패해도 두고 온 스레드의 줄이 바로 보인다', async () => {
  const ui = await screen();
  await ui.open('a');
  ui.type('msg:a', '두고 간 글');
  ui.s.unlisted.add('a');
  await ui.poll();
  expect(ui.$('work').textContent).not.toContain(ORPHAN); // 지금 열린 스레드는 줄이 없다
  ui.s.listStatus = 500;
  await ui.makeTask();
  expect(ui.$('work').textContent).toContain(ORPHAN);
});

it('일 맡기기 성공 뒤 읽기는 한 번만 돈다', async () => {
  const ui = await screen();
  ui.s.gets.length = 0;
  await ui.makeTask();
  expect(ui.s.gets.sort()).toEqual(['/api/human/threads/b', '/api/human/work']);
});
