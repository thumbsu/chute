// DOM 연결만 한다. 표시 값은 view.js, 요청은 api.js가 정한다.
// 에이전트가 쓴 글은 자료다(P5): 모든 글은 el()이 텍스트 노드로만 넣고 innerHTML은 쓰지 않는다.
//
// 화면 원칙. 강제 지점은 괄호 안 한 곳이다.
// U1 초안은 (칸, 대상) 키 하나에 산다: 답하기 reply:<스레드>:<티켓>:<질문>, 메시지 msg:<스레드>, 일 맡기기 task. 초점·커서 보존도 같은 키 (state.drafts, 폼 항목의 key)
//    화면에 붙은 칸의 입력만 초안을 쓴다. 사라진 칸에 늦게 온 입력은 버린다 (draftField)
// U2 쓰기 성공은 보낸 순간의 내용과 지금 초안이 같을 때만 그 초안을 지운다 (submit, 일 맡기기 처리기)
// U3 다시 그릴 때 초점이 있거나 IME 조합 중인 입력 칸은 새로 만들지 않는다. 기록과 상태 표시만 다시 그린다 (renderThread의 take, reconcile)
// U4 쓰기가 끝나면 단추 상태를 바로 다시 그린다 (syncAll, 읽기를 기다리지 않음)
// U5' 알림은 한 곳(renderNotes)에서 그린다. 읽기 쪽은 출처(list, thread, contract, moved)별로 state.notes에, 쓰기는 칸(행동 키: task, msg:<스레드>, reply:<스레드>:<티켓>:<질문>)별로
//     state.writeNotes에 둔다(react). 일반 오류는 그 칸이 소유해 같은 키의 다음 쓰기 결과만 바꾸거나 지운다.
//     예외: 로그인 만료(relogin) 안내는 어느 읽기나 쓰기든 성공(ok)하면 출처와 칸에 상관없이 모두 지운다 (setNote와 react가 함께 지나는 store)
// U6 읽기는 한 번에 하나다. 읽는 중이면 15초 자동 읽기는 시작하지 않고, 사용자 동작·쓰기 뒤 읽기는 끝난 뒤 한 번 더 읽도록 하나로 합친다 (refresh).
//    응답은 읽는 대상이 바뀐 경우(state.seq, 스레드 전환)에만 버린다. 느린 응답이 15초마다 버려져 화면이 안 그려지는 일이 없다
// U7' 쓰기의 busy 해제는 한 곳이 맡는다. 409는 다시 읽기가 끝난 뒤에 풀고 알린다. 그 쓰기의 대상을 실제로 읽었을 때만 "다시 읽었어요"라고 말한다 (finishWrite)
// U8' 닫힌 질문의 답 칸에 남은 글은 같은 스레드의 메시지 칸 초안 뒤에 붙이고 알린다. 서버 대화에 같은 글의 답이 있거나 공백뿐이면 지운다
//     판정은 초안만 본다 (view.js의 movesDraft, renderThread의 moveClosedDrafts)
// U11 칸을 뗄 때는 그 칸의 화면 값을 초안에 한 번 적는다. 조합 중에 떼이면 입력 사건이 오지 않거나 버려지기 때문이다 (replaceForms)
// U10 작업 목록에 없고 지금 열려 있지도 않은 스레드에 남은 초안은 작업 목록 아래 줄로 보인다 (view.js의 orphanThreads, renderWork)
// U9 서버의 Chute-Contract가 화면이 아는 버전보다 크면 배너에 알린다. 막지는 않는다 (readOnce, view.js의 newerContract)
import { createApi } from './api.js';
import { ACK_STEPS, cardLabel, errorText, movesDraft, newerContract, orphanThreads, replyMode, threadOf, timeline, waitingQuestion } from './view.js';

const api = createApi();
const $ = (id) => document.getElementById(id);

const ATTRS = new Set(['class', 'type', 'placeholder', 'rows', 'maxlength', 'href', 'target', 'rel', 'role', 'aria-current', 'aria-label', 'data-key']);
// 그리기 도우미 하나: 자식은 문자열이면 텍스트 노드, 속성은 위 목록만 받는다.
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'on') for (const [name, fn] of Object.entries(value)) node.addEventListener(name, fn);
    else if (key === 'disabled') node.disabled = Boolean(value);
    else if (ATTRS.has(key)) node.setAttribute(key, String(value));
  }
  const add = (child) => {
    if (Array.isArray(child)) child.forEach(add);
    else if (child instanceof Node) node.append(child);
    else if (child !== undefined && child !== null && child !== false) node.append(document.createTextNode(String(child)));
  };
  children.forEach(add);
  return node;
}
const fill = (parent, ...children) => parent.replaceChildren(...children.flat(Infinity).filter(Boolean));

// busy: 요청 중인 행동 키. drafts: 쓰던 글(키별 보관). seq: 읽는 대상(열린 스레드)이 바뀔 때만 올라가 늦게 온 응답을 거른다.
// forms: 지금 그려진 입력 구역(키별). composing: IME 조합 중인 칸. notes: 읽기 쪽 알림. writeNotes: 칸별 쓰기 알림.
const state = {
  work: [],
  threadId: null,
  thread: null,
  threadFailed: false,
  drafts: new Map(),
  busy: new Set(),
  seq: 0,
  forms: new Map(),
  composing: null,
  notes: new Map(),
  writeNotes: new Map(),
};
const when = (ms) => (ms ? new Date(Number(ms)).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
const who = (id) => (id === 'human' ? '나' : String(id ?? ''));

// 알림은 state.notes와 state.writeNotes에 두고 여기서 한 번에 그린다(U5'). relogin이 하나라도 있으면 로그인 안내 하나만 보이고
// 폼 오류 칸은 비운다. 그 밖의 오류는 where가 'form'이면 폼 오류 칸, 아니면 배너에 한 줄씩 보인다.
function renderNotes() {
  const box = $('banner');
  const failure = $('task-error');
  const active = [...state.notes.values(), ...state.writeNotes.values()];
  const relogin = active.some((n) => n.kind === 'relogin');
  const lines = relogin ? [] : [...new Set(active.filter((n) => n.where !== 'form').map((n) => n.message))];
  const formText = relogin ? '' : (active.find((n) => n.where === 'form')?.message ?? '');
  box.hidden = !relogin && lines.length === 0;
  if (relogin)
    fill(
      box,
      '로그인이 만료됐어요. ',
      el('a', { href: './', target: '_blank', rel: 'noopener' }, '새 탭에서 로그인'),
      '한 뒤 이 화면에서 같은 단추를 다시 눌러 주세요. 쓰던 글은 그대로예요.',
    );
  else fill(box, lines.map((line) => el('div', {}, line)));
  failure.hidden = formText === '';
  failure.textContent = formText;
}
// 알림을 저장하는 한 곳(U5'). 성공한 결과의 알림({kind:'ok'})이 오면 모든 만료 안내를 지운다. null은 그 자리만 비운다.
function store(map, key, note) {
  if (note?.kind === 'ok')
    for (const notes of [state.notes, state.writeNotes])
      for (const [k, n] of notes.entries()) if (n?.kind === 'relogin') notes.delete(k);
  if (note && note.kind !== 'ok') map.set(key, note);
  else map.delete(key);
  renderNotes();
}
const setNote = (source, note) => store(state.notes, source, note);
// tail: 409 안내 뒤에 붙이는 말(U7'). finishWrite만 넘긴다.
const noteOf = (result, where = 'banner', tail = '') =>
  result.kind === 'ok'
    ? { kind: 'ok' }
    : result.kind === 'relogin'
      ? { kind: 'relogin', message: '', where }
      : { kind: 'error', message: errorText(result.status, result.data) + tail, where };

// 쓰기 알림: 그 칸(key)의 것을 바꾸거나 지운다.
const react = (key, note) => store(state.writeNotes, key, note);

// 쓰기를 마무리하는 한 곳(U7'). busy는 여기서만 푼다. 409는 자동 재전송 없이 목록과 스레드를 다시 읽고, 그 뒤에 풀고 알린다.
// 풀자마자 다시 그려 busy 중에 미룬 초안 이동을 한다.
async function finishWrite(key, result, where = 'banner') {
  const release = () => {
    state.busy.delete(key);
    syncAll();
    renderThread();
  };
  const conflict = result.kind === 'refetch';
  if (!conflict) {
    react(key, noteOf(result, where));
    release();
  }
  await refresh();
  if (!conflict) return;
  release();
  const thread = threadOf(key);
  const reread = !state.notes.has('list') && (!thread || (thread === state.threadId && !state.notes.has('thread') && !state.threadFailed));
  react(key, noteOf(result, where, reread ? ' 최신 내용을 다시 읽었어요.' : thread ? ' 그 스레드를 다시 열어 확인하세요.' : ''));
}

const draft = (key) => state.drafts.get(key) ?? '';
function draftField(key, props) {
  // 화면에 붙은 칸만 초안을 쓴다(U1).
  const save = () => {
    if (state.forms.get(key)?.input === node) state.drafts.set(key, node.value);
  };
  const node = el('textarea', {
    ...props,
    'data-key': key,
    on: {
      input: save,
      compositionstart: () => {
        state.composing = node;
      },
      compositionend: () => {
        if (state.composing === node) state.composing = null;
        save();
      },
    },
  });
  node.value = draft(key);
  return node;
}

// 입력 구역 하나: node(화면), input(글칸), buttons(요청 중에 끄는 단추). 키는 busy와 drafts가 함께 쓴다.
const entryOf = (key, node, input, buttons) => ({ key, node, input, buttons });
function syncEntry(entry) {
  for (const button of entry.buttons) button.disabled = state.busy.has(entry.key);
  if (state.composing !== entry.input && entry.input.value !== draft(entry.key)) entry.input.value = draft(entry.key);
}
// 쓰기 시작과 끝에 바로 부른다(U4). 다음 읽기를 기다리지 않는다.
function syncAll() {
  state.forms.forEach(syncEntry);
  $('task-submit').disabled = state.busy.has('task');
}
const holdsInput = (entry) => entry.node.isConnected && (document.activeElement === entry.input || state.composing === entry.input);

function chip(item) {
  const label = cardLabel(item);
  return el('span', { class: 'chip ' + label.tone }, label.text);
}
function steps(item) {
  const label = cardLabel(item);
  return el(
    'div',
    { class: 'steps', 'aria-label': label.ackText },
    ACK_STEPS.map((_, i) => el('span', { class: 'step' + (i <= label.ackStep ? ' on' : '') })),
    el('span', { class: 'ack' }, label.ackText),
  );
}

function renderWork() {
  const orphans = orphanThreads(state.drafts, state.work.map((item) => item.thread_id), state.threadId);
  $('work-empty').hidden = state.work.length + orphans.length > 0;
  fill(
    $('work'),
    state.work.map((item) =>
      el(
        'li',
        {},
        el(
          'button',
          { type: 'button', class: 'card', 'aria-current': item.thread_id === state.threadId, on: { click: () => select(item.thread_id) } },
          el('span', { class: 'title' }, item.title),
          el('span', {}, chip(item)),
          steps(item),
          el('span', { class: 'meta' }, who(item.from_id) + ' → ' + who(item.to_id) + ' · ' + when(item.created_at)),
        ),
      ),
    ),
    orphans.map((id) =>
      el('li', {}, el('button', { type: 'button', class: 'card', on: { click: () => select(id) } }, el('span', { class: 'title' }, '보내지 않은 글이 있는 스레드'))),
    ),
  );
}

function bubble(entry) {
  const decision = entry.decision === 'approved' ? '승인' : entry.decision === 'rejected' ? '거절' : entry.decision;
  const head = el(
    'span',
    { class: 'who' },
    who(entry.author),
    entry.type === 'ticket' ? ' → ' + who(entry.to) : '',
    decision ? el('span', { class: 'tag' }, decision) : null,
    el('span', { class: 'tag' }, when(entry.at)),
  );
  const classes = ['bubble'];
  if (entry.author === 'human') classes.push('me');
  if (entry.type === 'question') classes.push('ask');
  if (entry.type === 'result') classes.push('result', entry.outcome && entry.outcome !== 'done' ? 'failed' : 'ok');
  const body = [entry.title, entry.text].filter(Boolean).join('\n') || (entry.type === 'result' ? '결과: ' + (entry.outcome ?? '') : '');
  return el('div', { class: classes.join(' ') }, head, body);
}

// sent: 보낸 순간의 글칸 내용. 성공해도 그 사이 사람이 고쳐 쓴 글은 지우지 않는다(U2).
async function submit(key, send, sent) {
  if (state.busy.has(key)) return;
  state.busy.add(key);
  syncAll();
  const result = await send();
  if (result.kind === 'ok') {
    if (draft(key) === sent) state.drafts.delete(key);
    if (key === 'msg:' + state.threadId) setNote('moved', null);
  }
  await finishWrite(key, result);
}

const replyKey = (ticket) => 'reply:' + state.threadId + ':' + ticket.id + ':' + ticket.waiting_question_id;

function replyForm(ticket, thread) {
  const key = replyKey(ticket);
  const mode = replyMode(ticket);
  const answer = (decision) => {
    const sent = draft(key);
    const typed = sent.trim();
    const body = typed || (decision === 'approved' ? '승인합니다.' : decision === 'rejected' ? '거절합니다.' : '');
    if (body) submit(key, () => api.reply(ticket.id, ticket.waiting_question_id, body, decision), sent);
  };
  const input = draftField(key, { rows: 2, maxlength: 10000, placeholder: mode === 'approval' ? '이유를 적어도 돼요 (선택)' : '답을 적어 주세요' });
  const buttons =
    mode === 'approval'
      ? [el('button', { type: 'button', class: 'good', on: { click: () => answer('approved') } }, '승인'), el('button', { type: 'button', class: 'bad', on: { click: () => answer('rejected') } }, '거절')]
      : [el('button', { type: 'button', class: 'primary', on: { click: () => answer() } }, '답하기')];
  // 같은 제목의 하위 티켓이 둘이어도 구분되게 질문한 에이전트와 질문 본문을 함께 보인다(textContent만, P5).
  const asked = waitingQuestion(thread, ticket);
  const node = el(
    'div',
    { class: 'reply' },
    el('h3', {}, (mode === 'approval' ? '승인이 필요해요: ' : '답을 기다려요: ') + ticket.title),
    asked ? el('p', { class: 'asked' }, who(asked.author) + (asked.body ? ': ' + asked.body : '')) : null,
    input,
    el('div', { class: 'actions' }, buttons),
  );
  return entryOf(key, node, input, buttons);
}

function sendForm(threadId) {
  const key = 'msg:' + threadId;
  const input = draftField(key, { rows: 2, maxlength: 10000, placeholder: '이 스레드에 메시지 보내기. 맨 앞에 @이름을 쓰면 등록된 에이전트 이름일 때만 전달돼요. 모르는 이름은 기록만 돼요.' });
  const button = el(
    'button',
    {
      type: 'button',
      class: 'primary',
      on: {
        click: () => {
          const sent = draft(key);
          if (sent.trim()) submit(key, () => api.sendMessage(threadId, sent.trim()), sent);
        },
      },
    },
    '보내기',
  );
  return entryOf(key, el('div', { class: 'send' }, input, el('div', { class: 'actions' }, button)), input, [button]);
}

// 부모의 자식을 nodes 순서로 맞춘다. 남는 것을 먼저 지우고, 이미 제자리에 있는 노드는 옮기지 않아 초점이 유지된다.
function reconcile(parent, nodes) {
  const keep = new Set(nodes);
  for (const child of [...parent.children]) if (!keep.has(child)) child.remove();
  nodes.forEach((node, i) => {
    if (parent.children[i] !== node) parent.insertBefore(node, parent.children[i] ?? null);
  });
}

// 입력 구역을 바꾸는 한 곳(U11). 사라지거나 다른 노드로 바뀌는 칸의 값을 먼저 초안에 적는다.
// 떼어 내는 칸에서 바로 오는 입력 사건은 버리도록, 노드를 떼기 전에 부른다(U1).
function replaceForms(next) {
  for (const [key, { input }] of state.forms) {
    if (next.get(key)?.input === input) continue;
    state.drafts.set(key, input.value);
    if (state.composing === input) state.composing = null;
  }
  state.forms = next;
}

// U8': 지금 스레드의 답 키인데 칸이 없어진 초안을 메시지 칸 초안 뒤에 붙인다. 초안을 기준으로 보므로 다른 스레드를 보던 사이에 닫힌 것도 옮긴다.
// 답이나 메시지를 보내는 중이거나 메시지 칸이 IME 조합 중이면 초안을 그대로 두고 다음 그리기에서 옮긴다.
function moveClosedDrafts() {
  const sendKey = 'msg:' + state.threadId;
  if (state.busy.has(sendKey) || state.composing === state.forms.get(sendKey).input) return;
  for (const key of [...state.drafts.keys()]) {
    if (!key.startsWith('reply:') || threadOf(key) !== state.threadId || state.forms.has(key) || state.busy.has(key)) continue;
    const text = draft(key);
    state.drafts.delete(key);
    const [, , ticketId, questionId] = key.split(':');
    if (!movesDraft(state.thread, ticketId, questionId, text)) continue;
    state.drafts.set(sendKey, [draft(sendKey), text].filter(Boolean).join('\n'));
    setNote('moved', { kind: 'info', message: '닫힌 질문에 쓰던 글을 메시지 칸으로 옮겼어요.', where: 'banner' });
  }
}

// 다시 그리기(15초 읽기 포함). 초점이 있거나 IME 조합 중인 입력 구역은 그대로 두고 기록과 상태만 새로 그린다(U3).
function renderThread() {
  const box = $('detail');
  if (!state.threadId || !state.thread) {
    replaceForms(new Map());
    const text = !state.threadId ? '왼쪽에서 작업을 고르면 대화가 보여요.' : state.threadFailed ? '대화를 불러오지 못했어요. 새로고침을 눌러 다시 읽어 주세요.' : '불러오는 중이에요.';
    return fill(box, el('p', { class: 'empty' }, text));
  }
  const tickets = state.thread.tickets ?? [];
  const next = new Map();
  const take = (key, build) => {
    const old = state.forms.get(key);
    const entry = old && holdsInput(old) ? old : build();
    next.set(key, entry);
    return entry;
  };
  const replies = tickets.filter((t) => replyMode(t)).map((t) => take(replyKey(t), () => replyForm(t, state.thread)));
  const send = take('msg:' + state.threadId, () => sendForm(state.threadId));
  replaceForms(next);
  moveClosedDrafts();
  reconcile(box, [
    el('div', { class: 'thread-head' }, el('h2', {}, tickets[0]?.title ?? '스레드'), tickets.map(chip)),
    el('div', { class: 'log' }, timeline(state.thread).map(bubble)),
    ...replies.map((e) => e.node),
    send.node,
  ]);
  syncAll();
}

async function loadThread(seq) {
  const id = state.threadId;
  if (!id) return;
  const result = await api.thread(id);
  if (seq !== state.seq || id !== state.threadId) return; // 늦게 온 응답은 버린다
  if (result.kind === 'ok') {
    state.thread = result.data;
    state.threadFailed = false;
    setNote('thread', noteOf(result));
  } else {
    state.threadFailed = true;
    setNote('thread', noteOf(result));
  }
  renderThread();
}

// 목록과 열린 스레드를 함께 한 번 읽는다. 쓰던 글은 drafts에 있으므로 다시 그려도 지워지지 않는다.
async function readOnce() {
  const seq = state.seq;
  const [list] = await Promise.all([api.work(), loadThread(seq)]);
  const newer = newerContract(list.contract);
  setNote('contract', newer ? { kind: 'info', message: newer, where: 'banner' } : null);
  if (list.kind === 'ok' && Array.isArray(list.data)) {
    state.work = list.data;
    renderWork();
    setNote('list', noteOf(list));
  } else setNote('list', noteOf(list.kind === 'ok' ? { kind: 'error', status: list.status, data: null } : list));
}

// 읽기를 시작하는 한 곳(U6). 읽는 중에 온 요청은 하나로 합쳐 끝난 뒤 한 번 더 읽는다. auto(15초 tick)는 합치지 않고 버린다.
let reading = null;
let again = false;
function refresh({ auto = false } = {}) {
  if (reading) {
    if (!auto) again = true;
    return reading;
  }
  reading = (async () => {
    try {
      do {
        again = false;
        await readOnce();
      } while (again);
    } finally {
      reading = null;
    }
  })();
  return reading;
}

// 스레드를 여는 한 곳. 읽기는 부른 쪽이 시작한다(select는 바로, 일 맡기기는 finishWrite).
function open(threadId) {
  state.seq++;
  state.threadId = threadId;
  state.thread = null;
  state.threadFailed = false;
  setNote('thread', null);
  setNote('moved', null);
  renderThread();
  renderWork();
}

function select(threadId) {
  open(threadId);
  refresh();
}

$('task-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (state.busy.has('task')) return;
  const sentTitle = $('task-title').value;
  const sentBody = $('task-body').value;
  const title = sentTitle.trim();
  if (!title) return;
  state.busy.add('task');
  syncAll();
  const result = await api.createTask({ to: $('task-to').value.trim() || 'leader', title, body: sentBody });
  if (result.kind === 'ok') {
    // 보낸 뒤 고쳐 쓴 칸은 지우지 않는다(U2).
    if ($('task-title').value === sentTitle) $('task-title').value = '';
    if ($('task-body').value === sentBody) $('task-body').value = '';
    open(result.data.threadId ?? null);
  }
  await finishWrite('task', result, 'form');
});
$('reload').addEventListener('click', () => refresh());

renderThread();
refresh();
setInterval(() => {
  if (document.visibilityState === 'visible') refresh({ auto: true });
}, 15000);
