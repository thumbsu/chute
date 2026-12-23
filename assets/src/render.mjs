// 사용: node assets/src/render.mjs [이름...]   (이름 없으면 8장 모두)
// Chrome 경로는 환경 변수 CHROME_PATH로 바꾼다(기본: macOS의 Google Chrome).
// Chrome 헤드리스(임시 프로필)로 html을 열어 실제 렌더 결과를 측정하고 ../<이름>.png로 저장한다.
// 측정 script는 여기서 주입한다. html 파일에는 script가 없다.
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ALL = ['how-it-works', 'architecture', 'setup-steps', 'glossary'].flatMap((n) => [n, `${n}.en`]);
const names = process.argv.slice(2).length ? process.argv.slice(2) : ALL;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res) => { const s = createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });

const MEASURE = `(() => {
  const OK = new Set([0, 1, 2, 4, 8, 12, 16, 24, 32, 40]);  // 토큰 값(선 굵기 1,2 포함)
  const page = document.querySelector('.page');
  const pr = page.getBoundingClientRect();
  const sel = (el) => el.tagName.toLowerCase() + (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\\s+/).join('.') : '');
  const inSvg = (el) => el.closest('svg');
  const all = [...page.querySelectorAll('*')].filter((e) => !inSvg(e) || e.tagName === 'svg');
  const out = { size: [pr.width, pr.height], overflow: [], textOut: [], nonToken: [], fractional: [], gaps: {}, outer: null, boxes: {} };
  // 1) 넘침
  for (const el of all) {
    if (el.tagName === 'svg') continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'inline') continue;
    if (el.scrollWidth > el.clientWidth + 0.5 || el.scrollHeight > el.clientHeight + 0.5) out.overflow.push(sel(el) + ' ' + el.scrollWidth + 'x' + el.scrollHeight + ' > ' + el.clientWidth + 'x' + el.clientHeight);
  }
  // 2) 토큰 값이 아닌 padding/margin/gap
  const props = ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'marginTop', 'marginRight', 'marginBottom', 'marginLeft', 'rowGap', 'columnGap'];
  const seen = new Set();
  for (const el of all) {
    if (el.matches('.head .legend')) continue; // margin-left:auto(오른쪽 끝 정렬)
    const cs = getComputedStyle(el);
    for (const p of props) {
      const raw = cs[p]; if (raw === 'normal' || raw === 'auto') continue;
      const v = parseFloat(raw); if (Number.isNaN(v)) continue;
      const neg = v < 0;
      if (!OK.has(Math.abs(v))) { const k = sel(el) + ' ' + p + '=' + raw; if (!seen.has(k)) { seen.add(k); out.nonToken.push(k); } }
      else if (neg) { const k = sel(el) + ' ' + p + '=' + raw + ' (연결선 예외)'; if (!seen.has(k)) { seen.add(k); out.nonToken.push(k); } }
    }
  }
  // 3) 고정 크기 부품이 4의 배수인지
  for (const el of page.querySelectorAll('.icon-box,.pill,.badge,.num,.art')) {
    const r = el.getBoundingClientRect();
    for (const [n, v] of [['w', r.width], ['h', r.height]]) {
      if (n === 'w' && (el.matches('.pill,.badge'))) continue; // 글자 폭으로 정해지는 너비는 제외
      if (n === 'w' && el.matches('.art')) continue;
      if (Math.abs(v / 4 - Math.round(v / 4)) > 0.01) out.fractional.push(sel(el) + ' ' + n + '=' + v.toFixed(2));
    }
  }
  // 4) 박스 안쪽 여백(내용 bbox 와 테두리 안쪽 거리)과 글자가 박스를 벗어나는지
  const leafRects = (box) => {
    const rs = [];
    const walk = (n) => {
      if (n.nodeType === 3) { if (n.textContent.trim()) { const rg = document.createRange(); rg.selectNodeContents(n); for (const r of rg.getClientRects()) if (r.width) rs.push(r); } return; }
      if (n.nodeType !== 1) return;
      if (n.tagName === 'svg') { const g = n.firstElementChild; const r = (g || n).getBoundingClientRect(); if (r.width) rs.push(r); return; }
      const cs = getComputedStyle(n);
      if (cs.display === 'none' || cs.visibility === 'hidden') return;
      const painted = n !== box && (cs.backgroundColor !== 'rgba(0, 0, 0, 0)' || cs.backgroundImage !== 'none' || parseFloat(cs.borderTopWidth) > 0);
      if (painted) { const r = n.getBoundingClientRect(); if (r.width) rs.push(r); return; }
      for (const c of n.childNodes) walk(c);
    };
    for (const c of box.childNodes) walk(c);
    return rs;
  };
  const union = (rs) => rs.length ? { l: Math.min(...rs.map((r) => r.left)), t: Math.min(...rs.map((r) => r.top)), r: Math.max(...rs.map((r) => r.right)), b: Math.max(...rs.map((r) => r.bottom)) } : null;
  for (const box of page.querySelectorAll('.card,.pill,.badge,.art')) {
    const r = box.getBoundingClientRect(); const cs = getComputedStyle(box);
    const bw = [parseFloat(cs.borderTopWidth), parseFloat(cs.borderRightWidth), parseFloat(cs.borderBottomWidth), parseFloat(cs.borderLeftWidth)];
    const u = union(leafRects(box)); if (!u) continue;
    const m = [u.t - r.top - bw[0], r.right - bw[1] - u.r, r.bottom - bw[2] - u.b, u.l - r.left - bw[3]].map((v) => Math.round(v * 10) / 10);
    const cls = box.className.trim().split(/\\s+/).filter((c) => !['a'].includes(c)).join('.');
    (out.boxes[cls] ||= []).push(m);
    for (const rc of leafRects(box)) if (rc.right > r.right + 0.5 || rc.left < r.left - 0.5 || rc.bottom > r.bottom + 0.5 || rc.top < r.top - 0.5) { out.textOut.push(cls + ' ' + (box.textContent.trim().slice(0, 30))); break; }
  }
  // 5) 같은 종류 칸 사이 간격
  const cards = [...page.querySelectorAll('.card')].map((e) => e.getBoundingClientRect());
  const gh = new Set(), gv = new Set();
  for (let i = 0; i < cards.length; i++) for (let j = 0; j < cards.length; j++) if (i !== j) {
    const a = cards[i], b = cards[j];
    const ov = (x1, x2, y1, y2) => Math.min(x2, y2) - Math.max(x1, y1) > 4;
    if (ov(a.top, a.bottom, b.top, b.bottom) && b.left >= a.right - 0.5) gh.add(Math.round((b.left - a.right) * 10) / 10);
    if (ov(a.left, a.right, b.left, b.right) && b.top >= a.bottom - 0.5) gv.add(Math.round((b.top - a.bottom) * 10) / 10);
  }
  // 같은 줄에서 가장 가까운 이웃만 쓰려고, 가장 작은 값을 이웃 간격으로 본다
  const near = (set) => [...set].sort((x, y) => x - y);
  out.gaps = { horizontal: near(gh).slice(0, 6), vertical: near(gv).slice(0, 6) };
  // 같은 줄 칸의 top/높이
  const rows = {};
  for (const r of cards) { const k = Math.round(r.top); (rows[k] ||= []).push(Math.round(r.height * 10) / 10); }
  out.rowHeights = Object.entries(rows).map(([top, hs]) => top + ':' + [...new Set(hs)].join('/'));
  // 6) 그림 바깥 여백 넷(보이는 요소의 합집합과 그림 테두리 사이)
  const vis = [];
  for (const el of page.querySelectorAll('*')) {
    if (inSvg(el) && el.tagName !== 'svg') continue;
    const cs = getComputedStyle(el);
    const painted = cs.backgroundColor !== 'rgba(0, 0, 0, 0)' || cs.backgroundImage !== 'none' || parseFloat(cs.borderTopWidth) > 0;
    const r = el.getBoundingClientRect();
    if (el.tagName === 'svg') { const g = el.firstElementChild; if (g) vis.push(g.getBoundingClientRect()); }
    else if (painted && r.width ) vis.push(r);
    else { for (const n of el.childNodes) if (n.nodeType === 3 && n.textContent.trim()) { const rg = document.createRange(); rg.selectNodeContents(n); for (const x of rg.getClientRects()) if (x.width) vis.push(x); } }
  }
  const U = union(vis);
  out.outer = { top: U.t - pr.top, right: pr.right - U.r, bottom: pr.bottom - U.b, left: U.l - pr.left };
  return JSON.stringify(out);
})()`;

const port = await freePort();
const profile = mkdtempSync(join(tmpdir(), 'chute-render-'));
let chrome = null;
let ws = null;
const report = {};
try {
  chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  let spawnError = null;
  chrome.on('error', (e) => { spawnError = e; });
  let ok = false;
  for (let i = 0; i < 50 && !ok && !spawnError; i++) { try { await fetch(`http://127.0.0.1:${port}/json/version`); ok = true; } catch { await sleep(200); } }
  if (!ok) throw new Error('Chrome에 연결하지 못함 (CHROME_PATH를 확인): ' + (spawnError ? spawnError.message : CHROME));
  const t = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('CDP 연결 실패')); });
  let id = 0; const pending = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { const { res, rej } = pending.get(m.id); pending.delete(m.id); m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result); } };
  const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'eval'); return r.result.value; };
  await send('Page.enable'); await send('Runtime.enable');
  await send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
  for (const n of names) {
    await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1200, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: 'file://' + join(here, n + '.html') });
    await sleep(500);
    await ev('document.fonts.ready.then(() => 1)');
    const m = JSON.parse(await ev(MEASURE));
    const [w, h] = m.size;
    await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: Math.ceil(h), deviceScaleFactor: 1, mobile: false });
    const shot = await send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: w, height: h, scale: 1 }, captureBeyondViewport: false });
    writeFileSync(join(here, '..', n + '.png'), Buffer.from(shot.data, 'base64'));
    const text = await ev(`JSON.stringify([...document.querySelectorAll('.page')].flatMap(p=>{const o=[];const w=document.createTreeWalker(p,NodeFilter.SHOW_TEXT);let n;while(n=w.nextNode()){if(n.parentElement.closest('svg'))continue;const s=n.textContent.replace(/\\s+/g,' ').trim();if(s)o.push(s)}return o}))`);
    m.texts = JSON.parse(text);
    report[n] = m;
  }
} finally {
  try { ws?.close(); } catch { /* 이미 닫힘 */ }
  if (chrome && chrome.exitCode === null && chrome.signalCode === null && chrome.pid) {
    const exited = new Promise((r) => chrome.once('exit', r));
    chrome.kill();
    await Promise.race([exited, sleep(5000)]);
  }
  await sleep(500);
  rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
writeFileSync(process.env.CHUTE_REPORT || join(tmpdir(), 'chute-render-report.json'), JSON.stringify(report, null, 1));
for (const [n, m] of Object.entries(report)) console.log(n, m.size.join('x'), 'overflow', m.overflow.length, 'textOut', m.textOut.length, 'nonToken', m.nonToken.length, 'fractional', m.fractional.length, 'outer', JSON.stringify(m.outer));
