import { it, expect, afterEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONTRACT_VERSION } from '../src/core/contract';
import { BINDING_CHECKS, COLUMNS_SQL, OBJECTS_SQL, checkSecrets, findPlaceholders, stripJsonc, checkBindings, parseConfig, schemaSignature } from '../src/cli/doctor-checks';
import { exitCode, extractJson, formatReport, guard, runDoctor, type Exec, type Fetch } from '../src/cli/doctor';

const example = readFileSync('wrangler.example.jsonc', 'utf8');
const filled = example.replace('<your-chute-domain>', 'chute.example.com').replace('<your-d1-database-id>', '00000000-0000-0000-0000-000000000000');
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
function workdir(config: string | null = filled) {
  const dir = mkdtempSync(join(tmpdir(), 'chute-doctor-'));
  dirs.push(dir);
  cpSync('migrations', join(dir, 'migrations'), { recursive: true });
  if (config !== null) writeFileSync(join(dir, 'wrangler.jsonc'), config);
  return dir;
}

// ---- 설정 파일 ----

it('주석 안의 자리표시는 무시하고 값에 남은 자리표시만 찾는다', () => {
  expect(findPlaceholders(stripJsonc(example)).sort()).toEqual(['<your-chute-domain>', '<your-d1-database-id>']);
  expect(findPlaceholders(stripJsonc(filled))).toEqual([]);
  // 주석에만 있는 자리표시
  expect(findPlaceholders(stripJsonc('{ // "<your-x>"\n  /* <your-y> */ "a": 1 }'))).toEqual([]);
});

it('문자열 안의 // 와 /* 는 주석으로 보지 않는다', () => {
  const text = '{ "url": "https://x.example//a/*b*/", "p": "<your-z>", /* c */ "n": [1,], }';
  const stripped = stripJsonc(text);
  expect(parseConfig(stripped)).toMatchObject({ url: 'https://x.example//a/*b*/', p: '<your-z>', n: [1] });
  expect(findPlaceholders(stripped)).toEqual(['<your-z>']);
  expect(parseConfig(stripJsonc(example))).toMatchObject({ name: 'chute' });
});

it('바인딩 점검: DB·cron은 없으면 fail, 버전과 화면은 없으면 warn', () => {
  const ok = checkBindings(parseConfig(stripJsonc(filled))!);
  expect(ok.map((c) => c.status)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok']);
  const bare = checkBindings({});
  expect(Object.fromEntries(bare.map((c) => [c.id, c.status]))).toEqual({
    'config.d1': 'fail',
    'config.version': 'warn',
    'config.cron': 'fail',
    'config.email-wake': 'ok',
    'config.assets': 'warn',
  });
});

// ---- 비밀값 이름 ----

it('비밀값 이름 조합을 판정한다', () => {
  const by = (names: string[]) => Object.fromEntries(checkSecrets(names).map((c) => [c.id, c.status]));
  expect(by([])).toEqual({ 'secrets.access': 'fail', 'secrets.human': 'fail', 'secrets.slack': 'ok' });
  expect(by(['ACCESS_TEAM_DOMAIN'])['secrets.access']).toBe('fail');
  expect(by(['ACCESS_TEAM_DOMAIN', 'ACCESS_AUD', 'ALLOWED_HUMAN_EMAIL'])).toEqual({ 'secrets.access': 'ok', 'secrets.human': 'ok', 'secrets.slack': 'ok' });
  // 서비스 토큰만 있으면 CLI는 되지만 화면 로그인은 거절된다.
  expect(by(['ACCESS_TEAM_DOMAIN', 'ACCESS_AUD', 'ACCESS_SERVICE_TOKEN_ID'])['secrets.human']).toBe('warn');
  expect(by(['ACCESS_TEAM_DOMAIN', 'ACCESS_AUD', 'ALLOWED_HUMAN_EMAIL', 'SLACK_BOT_TOKEN'])['secrets.slack']).toBe('warn');
  const all = ['SLACK_SIGNING_SECRET', 'SLACK_BOT_TOKEN', 'ALLOWED_TEAM_ID', 'ALLOWED_CHANNEL_ID', 'ALLOWED_USER_ID'];
  expect(by(all)['secrets.slack']).toBe('ok');
  const partial = checkSecrets(['SLACK_BOT_TOKEN']).find((c) => c.id === 'secrets.slack')!;
  expect(partial.message).toContain('SLACK_SIGNING_SECRET');
  expect(partial.message).not.toContain('SLACK_BOT_TOKEN');
});

// ---- 실행기에 주입하는 가짜 wrangler와 fetch ----

const files = readdirSync('migrations').filter((f) => f.endsWith('.sql')).sort();
function remoteDb(applied: number) {
  const db = new DatabaseSync(':memory:');
  for (const f of files.slice(0, applied)) db.exec(readFileSync('migrations/' + f, 'utf8'));
  // D1이 만드는 내부 테이블은 비교에서 빠져야 한다.
  db.exec('CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB); CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT)');
  return db;
}
interface Fake {
  applied?: number;
  loggedIn?: boolean;
  secrets?: unknown;
  d1Fails?: boolean;
  extra?: string;
}
function fakeExec(f: Fake = {}): Exec & { calls: string[][] } {
  const db = remoteDb(f.applied ?? files.length);
  const fn = (async (args: string[]) => {
    fn.calls.push(args);
    if (args[0] === 'whoami') return f.loggedIn === false ? { code: 1, stdout: '{"error":"LEAK-WHOAMI-ERR"}' } : { code: 0, stdout: JSON.stringify({ loggedIn: true, email: 'LEAK-EMAIL-MARK@example.com', accounts: [] }) };
    if (args[0] === 'd1') {
      expect(args.slice(0, 2)).toEqual(['d1', 'execute']);
      expect(args).toEqual(expect.arrayContaining(['--remote', '--json', '--command']));
      if (f.d1Fails) return { code: 1, stdout: '{"error":{"text":"LEAK-D1-ERR"}}' };
      const rows = db.prepare(args[args.indexOf('--command') + 1]).all();
      return { code: 0, stdout: JSON.stringify([{ results: rows, success: true, meta: {} }], null, 2) };
    }
    if (args[0] === 'secret') {
      const secrets = f.secrets ?? [{ name: 'ACCESS_TEAM_DOMAIN', type: 'secret_text' }, { name: 'ACCESS_AUD', type: 'secret_text' }, { name: 'ALLOWED_HUMAN_EMAIL', type: 'secret_text' }, { name: 'ACCESS_SERVICE_TOKEN_ID', type: 'secret_text' }];
      return { code: 0, stdout: JSON.stringify(secrets) };
    }
    return { code: 1, stdout: '' };
  }) as Exec & { calls: string[][] };
  fn.calls = [];
  return fn;
}

const accessLogin = () => new Response(null, { status: 302, headers: { location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/chute.example.com?kid=LEAK-LOCATION-MARK' } });
type Handler = (request: Request) => Response | Promise<Response>;
function fakeFetch(over: Record<string, Handler> = {}): Fetch & { seen: Request[] } {
  const fn = (async (request: Request) => {
    fn.seen.push(request);
    const url = new URL(request.url);
    const handler = over[request.method + ' ' + url.pathname];
    if (handler) return handler(request);
    switch (request.method + ' ' + url.pathname) {
      case 'GET /.well-known/oauth-protected-resource':
        return new Response('{}', { status: 200, headers: { 'Chute-Contract': String(CONTRACT_VERSION), 'Chute-Server-Version': 'v-abc' } });
      case 'GET /api/app/work':
      case 'POST /mcp':
        return Response.json({ error: 'unauthorized' }, { status: 401 });
      case 'GET /api/admin/agents':
        return request.headers.get('CF-Access-Client-Id')
          ? Response.json([{ id: 'muse', role: 'leader', enabled: 1, token: 'LEAK-BODY-MARK' }])
          : accessLogin();
      default:
        return accessLogin();
    }
  }) as Fetch & { seen: Request[] };
  fn.seen = [];
  return fn;
}
const env = { CF_ACCESS_CLIENT_ID: 'LEAK-ID-MARK', CF_ACCESS_CLIENT_SECRET: 'LEAK-SECRET-MARK', CLOUDFLARE_API_TOKEN: 'LEAK-API-MARK' };
const byId = (checks: Awaited<ReturnType<typeof runDoctor>>) => Object.fromEntries(checks.map((c) => [c.id, c]));

it('모든 것이 맞으면 fail 없이 끝나고 종료 코드는 0이다', async () => {
  const exec = fakeExec();
  const checks = await runDoctor({ cwd: workdir(), env, exec, fetch: fakeFetch() });
  expect(checks.filter((c) => c.status !== 'ok'), formatReport(checks)).toEqual([]);
  expect(exitCode(checks)).toBe(0);
  // 원격 점검은 읽기만 한다: whoami, d1 execute(SELECT), secret list뿐이다.
  expect(exec.calls.map((c) => c.slice(0, 2).join(' '))).toEqual(['whoami --json', 'd1 execute', 'd1 execute', 'secret list']);
  for (const c of exec.calls.filter((c) => c[0] === 'd1')) expect(c[c.indexOf('--command') + 1]).toMatch(/^SELECT /);
});

it('0001~0005만 적용한 원격은 0006부터 빠졌다고 알리고 종료 코드 1이다', async () => {
  const checks = await runDoctor({ cwd: workdir(), env, exec: fakeExec({ applied: 5 }), fetch: fakeFetch() });
  const m = byId(checks)['migrations.remote'];
  expect(m.status).toBe('fail');
  expect(m.message).toContain('0006_inbox_seq_cards.sql부터 빠짐');
  expect(m.message).toContain('3개');
  expect(m.fix).toContain('--file migrations/0006_inbox_seq_cards.sql');
  expect(m.fix.indexOf('0006_')).toBeLessThan(m.fix.indexOf('0007_'));
  expect(exitCode(checks)).toBe(1);
});

it('0001만 있는 원격은 스키마가 같은 0002·0003을 건너뛰고 0004부터 빠졌다고 한다', async () => {
  const checks = await runDoctor({ cwd: workdir(), env, exec: fakeExec({ applied: 1 }), fetch: fakeFetch() });
  expect(byId(checks)['migrations.remote'].message).toContain('0004_ticket_replies.sql부터 빠짐');
});

it('빈 원격 DB(chute 표 없음)는 warn이 아니라 fail이고 0001부터 빠졌다고 한다', async () => {
  const checks = await runDoctor({ cwd: workdir(), env, exec: fakeExec({ applied: 0 }), fetch: fakeFetch() });
  const m = byId(checks)['migrations.remote'];
  expect(m.status).toBe('fail');
  expect(m.message).toContain(files[0] + '부터 빠짐');
  expect(m.message).toContain(String(files.length) + '개');
  expect(m.fix).toContain('--file migrations/' + files[0]);
  expect(exitCode(checks)).toBe(1);
});

it('스키마 서명은 열 순서만 다른 DB를 같게 보고, 열의 타입이 다르면 다르게 본다', () => {
  const sign = (ddl: string) => {
    const db = new DatabaseSync(':memory:');
    db.exec(ddl);
    const sig = schemaSignature(db.prepare(OBJECTS_SQL).all(), db.prepare(COLUMNS_SQL).all());
    db.close();
    return sig;
  };
  const base = sign('CREATE TABLE results (id TEXT PRIMARY KEY, source TEXT, idem_key TEXT NOT NULL)');
  expect(sign('CREATE TABLE results (id TEXT PRIMARY KEY, idem_key TEXT NOT NULL, source TEXT)')).toBe(base);
  expect(sign('CREATE TABLE results (id TEXT PRIMARY KEY, source INTEGER, idem_key TEXT NOT NULL)')).not.toBe(base);
  expect(sign('CREATE TABLE results (id TEXT PRIMARY KEY, source TEXT, idem_key TEXT)')).not.toBe(base);
});

it('점검 하나가 던져도 그 점검만 fail이고 나머지와 요약은 계속된다', async () => {
  // 설정 모양이 틀림: d1_databases가 배열이 아님 -> d1 점검만 fail이고 version, cron, assets 점검은 그대로 남는다. 배포 점검도 CHUTE_URL로 계속된다.
  const broken = filled.replace(/"d1_databases":\s*\[[^\]]*\]/, '"d1_databases": "oops"');
  expect(broken).not.toBe(filled);
  const first = await runDoctor({ cwd: workdir(broken), env: { ...env, CHUTE_URL: 'https://chute.example.com' }, exec: fakeExec(), fetch: fakeFetch() });
  const a = byId(first);
  expect(first.filter((c) => c.id === 'config.d1')).toHaveLength(1);
  expect(a['config.d1'].status).toBe('fail');
  expect(a['config.d1'].message).toContain('d1_databases에 binding이 DB인 항목이 없음');
  expect(a['config.version'].status).toBe('ok');
  expect(a['config.cron'].status).toBe('ok');
  expect(a['config.assets'].status).toBe('ok');
  // 모양이 틀린 다른 설정(triggers, assets)도 점검마다 따로 판정된다.
  const shaky = filled.replace(/"triggers":\s*\{[^}]*\}/, '"triggers": null').replace(/"assets":\s*\{[^}]*\}/, '"assets": 7');
  expect(shaky).not.toBe(filled);
  const shakyChecks = byId(await runDoctor({ cwd: workdir(shaky), env: { ...env, CHUTE_URL: 'https://chute.example.com' }, exec: fakeExec(), fetch: fakeFetch() }));
  expect(shakyChecks['config.d1'].status).toBe('ok');
  expect(shakyChecks['config.version'].status).toBe('ok');
  expect(shakyChecks['config.cron'].status).toBe('fail');
  expect(a['deploy.discovery'].status).toBe('ok');
  expect(a['access.protected /app/'].status).toBe('ok');
  expect(formatReport(first)).toContain('요약:');
  expect(exitCode(first)).toBe(1);

  // wrangler 실행기가 거절(reject)해도 다른 점검은 계속된다. 오류 원문은 출력에 없다.
  const exec: Exec = async () => {
    throw new Error('LEAK-EXEC-REJECT-MARK');
  };
  const second = await runDoctor({ cwd: workdir(), env, exec, fetch: fakeFetch() });
  const b = byId(second);
  expect(b['wrangler.login'].status).toBe('fail');
  expect(b['deploy.discovery'].status).toBe('ok');
  expect(b['cli.auth'].status).toBe('ok');
  expect(formatReport(second)).not.toContain('LEAK-EXEC-REJECT-MARK');
});

it('설정 점검 하나가 실제로 던지면 실행기 guard가 그 점검만 fail로 남기고 나머지는 판정한다', async () => {
  const config = new Proxy({}, { get: (_t, key) => { if (key === 'd1_databases') throw new TypeError('LEAK-CONFIG-MARK'); return undefined; } });
  const out = (await Promise.all(BINDING_CHECKS.map(([id, run]) => guard(id, () => run(config as never))))).flat();
  expect(out.map((c) => [c.id, c.status])).toEqual([['config.d1', 'fail'], ['config.version', 'warn'], ['config.cron', 'fail'], ['config.email-wake', 'ok'], ['config.assets', 'warn']]);
  expect(out[0].message).toContain('TypeError');
  expect(JSON.stringify(out)).not.toContain('LEAK-CONFIG-MARK');
});

it('다른 표만 있고 chute 표가 하나도 없는 원격 DB도 0001부터 빠졌다고 fail이다', async () => {
  const wrapped: Exec = async (args) => {
    if (args[0] === 'd1') {
      const db = new DatabaseSync(':memory:');
      db.exec('CREATE TABLE other_app (id INTEGER PRIMARY KEY, note TEXT)');
      const rows = db.prepare(args[args.indexOf('--command') + 1]).all();
      return { code: 0, stdout: JSON.stringify([{ results: rows, success: true, meta: {} }]) };
    }
    return fakeExec()(args);
  };
  const checks = await runDoctor({ cwd: workdir(), env, exec: wrapped, fetch: fakeFetch() });
  const m = byId(checks)['migrations.remote'];
  expect(m.status).toBe('fail');
  expect(m.message).toContain('chute 표가 하나도 없음');
  expect(m.message).toContain(files[0] + '부터 빠짐');
  expect(m.fix).toContain('--file migrations/' + files[0]);
  expect(exitCode(checks)).toBe(1);
});

it('로컬 마이그레이션 SQL이 깨져도 원격 마이그레이션 점검만 fail이다', async () => {
  const dir = workdir();
  writeFileSync(join(dir, 'migrations', '9999_broken.sql'), 'CREATE TABLE ((;');
  const checks = await runDoctor({ cwd: dir, env, exec: fakeExec(), fetch: fakeFetch() });
  const r = byId(checks);
  expect(r['migrations.remote'].status).toBe('fail');
  expect(r['secrets.access'].status).toBe('ok');
  expect(r['deploy.discovery'].status).toBe('ok');
});

it('어느 단계와도 맞지 않는 원격 스키마는 warn이다', async () => {
  const exec = fakeExec();
  const run = exec;
  const wrapped: Exec = async (args) => {
    if (args[0] === 'd1' && args.includes(COLUMNS_SQL)) return { code: 0, stdout: JSON.stringify([{ results: [{ tbl: 'tickets', cid: 0, col: 'only', type: 'TEXT', nn: 0, pk: 0 }] }]) };
    return run(args);
  };
  const checks = await runDoctor({ cwd: workdir(), env, exec: wrapped, fetch: fakeFetch() });
  expect(byId(checks)['migrations.remote'].status).toBe('warn');
});

it('원격 D1을 읽지 못하면 그 점검만 skip이고 나머지는 계속된다', async () => {
  const checks = await runDoctor({ cwd: workdir(), env, exec: fakeExec({ d1Fails: true }), fetch: fakeFetch() });
  const r = byId(checks);
  expect(r['migrations.remote'].status).toBe('skip');
  expect(r['secrets.access'].status).toBe('ok');
  expect(exitCode(checks)).toBe(0);
});

it('database_name이 없고 binding과 database_id만 있어도 비밀값과 마이그레이션을 점검하고 바인딩 이름으로 안내한다', async () => {
  const noName = filled.replace('"database_name": "chute-db", ', '');
  expect(noName).not.toContain('database_name');
  const exec = fakeExec({ applied: files.length - 1 });
  const checks = await runDoctor({ cwd: workdir(noName), env, exec, fetch: fakeFetch() });
  const r = byId(checks);
  expect(r['secrets.access'].status).toBe('ok');
  expect(r['migrations.remote'].status).toBe('fail');
  expect(r['migrations.remote'].fix).toContain('wrangler d1 execute DB --remote --yes --file migrations/' + files[files.length - 1]);
  expect(exec.calls.filter((c) => c[0] === 'd1').every((c) => c[2] === 'DB')).toBe(true);
  expect(exec.calls.map((c) => c[0])).toContain('secret');
});

it('wrangler 로그인이 안 되어 있으면 원격 점검을 건너뛰고 login 안내를 한다', async () => {
  const exec = fakeExec({ loggedIn: false });
  const checks = await runDoctor({ cwd: workdir(), env, exec, fetch: fakeFetch() });
  const r = byId(checks);
  expect(r['wrangler.login']).toMatchObject({ status: 'warn', fix: 'npx wrangler login' });
  expect(r['migrations.remote'].status).toBe('skip');
  expect(r['secrets'].status).toBe('skip');
  expect(exec.calls).toEqual([['whoami', '--json']]);
  // HTTP 점검은 wrangler 없이도 계속된다.
  expect(r['deploy.discovery'].status).toBe('ok');
});

it('자리표시가 남은 설정은 fail이고 원격 점검은 시도하지 않는다', async () => {
  const exec = fakeExec();
  const checks = await runDoctor({ cwd: workdir(example), env, exec, fetch: fakeFetch() });
  const r = byId(checks);
  expect(r['config.placeholder'].status).toBe('fail');
  expect(r['config.placeholder'].message).toContain('<your-chute-domain>');
  expect(exec.calls).toEqual([]);
  expect(exitCode(checks)).toBe(1);
});

it('wrangler.jsonc가 없으면 fail 하나와 skip들이다', async () => {
  const exec = fakeExec();
  const checks = await runDoctor({ cwd: workdir(null), env: {}, exec, fetch: fakeFetch() });
  expect(byId(checks)['config.file'].status).toBe('fail');
  expect(exec.calls).toEqual([]);
});

it('비밀값 이름이 모자라면 fail이다', async () => {
  const checks = await runDoctor({ cwd: workdir(), env, exec: fakeExec({ secrets: [{ name: 'SLACK_BOT_TOKEN' }] }), fetch: fakeFetch() });
  const r = byId(checks);
  expect(r['secrets.access'].status).toBe('fail');
  expect(r['secrets.human'].status).toBe('fail');
  expect(r['secrets.slack'].status).toBe('warn');
});

// ---- 배포 응답 ----

it('Access 보호와 과보호를 응답으로 판정한다', async () => {
  const fetch = fakeFetch({
    // /app/은 Access 애플리케이션에 안 넣어 Worker가 정적 파일로 바로 내준다.
    'GET /app/': () => new Response('<html>', { status: 200 }),
    // /api/admin/agents는 Access 없이 Worker가 401을 낸다.
    'GET /api/admin/agents': () => Response.json({ error: 'unauthorized' }, { status: 401 }),
    // /api/app/work를 Access가 가로챈다.
    'GET /api/app/work': () => accessLogin(),
  });
  const r = byId(await runDoctor({ cwd: workdir(), env: {}, exec: fakeExec(), fetch }));
  expect(r['access.protected /api/human/tickets'].status).toBe('ok');
  expect(r['access.protected /oauth/authorize'].status).toBe('ok');
  expect(r['access.protected /app/'].status).toBe('fail');
  // 하나만 넣고 끝나지 않게 보호할 경로 넷을 모두 안내한다.
  for (const rule of ['/api/human/*', '/api/admin/*', '/oauth/authorize', '/app/*']) expect(r['access.protected /app/'].fix).toContain(rule);
  expect(r['access.protected /api/admin/agents'].status).toBe('fail');
  expect(r['access.open GET /api/app/work'].status).toBe('fail');
  expect(r['access.open POST /mcp'].status).toBe('ok');
  expect(r['cli.auth'].status).toBe('skip');
});

it('자격 없는 요청은 redirect manual로 나가고 자격 증명을 싣지 않는다', async () => {
  const fetch = fakeFetch();
  await runDoctor({ cwd: workdir(), env, exec: fakeExec(), fetch });
  const probes = fetch.seen.filter((r) => !r.headers.has('cf-access-client-id'));
  expect(probes.length).toBe(1 + 4 + 2);
  for (const r of fetch.seen) expect(r.redirect).toBe('manual');
  expect(fetch.seen.filter((r) => r.headers.has('cf-access-client-secret'))).toHaveLength(1);
});

it('네트워크 오류는 그 점검만 skip이다', async () => {
  const fetch = fakeFetch({ 'GET /api/human/tickets': () => Promise.reject(new TypeError('LEAK-NET-MARK')) });
  const checks = await runDoctor({ cwd: workdir(), env: {}, exec: fakeExec(), fetch });
  const r = byId(checks);
  expect(r['access.protected /api/human/tickets'].status).toBe('skip');
  expect(r['access.protected /oauth/authorize'].status).toBe('ok');
  expect(exitCode(checks)).toBe(0);
  const down = await runDoctor({ cwd: workdir(), env: {}, exec: fakeExec(), fetch: (async () => Promise.reject(new Error('down'))) as Fetch });
  expect(down.filter((c) => c.id.startsWith('deploy.') || c.id.startsWith('access.')).every((c) => c.status === 'skip')).toBe(true);
});

it('배포 응답: 계약 버전이 다르면 fail, 서버 버전이 dev면 warn', async () => {
  const stale = fakeFetch({ 'GET /.well-known/oauth-protected-resource': () => new Response('{}', { headers: { 'Chute-Contract': '0', 'Chute-Server-Version': 'dev' } }) });
  const r = byId(await runDoctor({ cwd: workdir(), env: {}, exec: fakeExec(), fetch: stale }));
  expect(r['deploy.contract'].status).toBe('fail');
  expect(r['deploy.version'].status).toBe('warn');
  const missing = fakeFetch({ 'GET /.well-known/oauth-protected-resource': () => new Response('{}', { status: 404 }) });
  expect(byId(await runDoctor({ cwd: workdir(), env: {}, exec: fakeExec(), fetch: missing }))['deploy.discovery'].status).toBe('fail');
});

it('CLI 서비스 토큰: 200과 리더가 있으면 ok, 거절되면 fail, 리더가 없으면 warn', async () => {
  const run = async (handler: Handler) =>
    byId(await runDoctor({ cwd: workdir(), env, exec: fakeExec(), fetch: fakeFetch({ 'GET /api/admin/agents': handler }) }))['cli.auth'];
  expect((await run(() => Response.json([{ role: 'leader', enabled: 1 }]))).status).toBe('ok');
  expect((await run(() => Response.json({ error: 'unauthorized' }, { status: 401 }))).status).toBe('fail');
  expect((await run(() => accessLogin())).status).toBe('fail');
  // 200인데 본문을 읽지 못하면 리더가 없다고 단정하지 않는다.
  const unreadable = await run(() => new Response('<html>not json</html>', { status: 200 }));
  expect(unreadable.status).toBe('warn');
  expect(unreadable.message).toContain('응답 본문을 읽지 못해');
  expect(unreadable.message).not.toContain('리더가 없음');
  const noLeader = await run(() => Response.json([{ role: 'worker', enabled: 1 }]));
  expect(noLeader.status).toBe('warn');
  // 안내 순서: add -> eligible -> leader (사람 터미널에서)
  const fix = noLeader.fix;
  expect(fix.indexOf('add <id> <transport>')).toBeGreaterThanOrEqual(0);
  expect(fix.indexOf('add <id>')).toBeLessThan(fix.indexOf('eligible <id> 1'));
  expect(fix.indexOf('eligible <id> 1')).toBeLessThan(fix.indexOf('leader <id>'));
});

it('배포 주소는 wrangler.jsonc의 route나 CHUTE_URL에서 온다', async () => {
  const noRoute = filled.replace('"routes": [{ "pattern": "chute.example.com", "custom_domain": true }],', '');
  const none = byId(await runDoctor({ cwd: workdir(noRoute), env: {}, exec: fakeExec(), fetch: fakeFetch() }));
  expect(none['deploy.url'].status).toBe('skip');
  const fetch = fakeFetch();
  await runDoctor({ cwd: workdir(noRoute), env: { CHUTE_URL: 'https://other.example.org' }, exec: fakeExec(), fetch });
  expect(new Set(fetch.seen.map((r) => new URL(r.url).host))).toEqual(new Set(['other.example.org']));
  const http = byId(await runDoctor({ cwd: workdir(noRoute), env: { CHUTE_URL: 'http://plain.example.org' }, exec: fakeExec(), fetch: fakeFetch() }));
  expect(http['deploy.url'].status).toBe('skip');
});

// ---- 출력 ----

it('환경 변수, wrangler 원문, 응답 본문과 오류 문구는 출력에 나오지 않는다', async () => {
  const marks = ['LEAK-ID-MARK', 'LEAK-SECRET-MARK', 'LEAK-API-MARK', 'LEAK-EMAIL-MARK', 'LEAK-BODY-MARK', 'LEAK-LOCATION-MARK', 'LEAK-NET-MARK', 'LEAK-WHOAMI-ERR', 'LEAK-D1-ERR', 'LEAK-VALUE-MARK'];
  const scenarios: Array<[Fake, Record<string, Handler>]> = [
    [{ secrets: [{ name: 'ACCESS_AUD', value: 'LEAK-VALUE-MARK' }, { name: 'ACCESS_TEAM_DOMAIN', value: 'LEAK-VALUE-MARK' }] }, {}],
    [{ loggedIn: false }, {}],
    [{ d1Fails: true }, { 'GET /api/human/tickets': () => Promise.reject(new TypeError('LEAK-NET-MARK')) }],
    [{ applied: 5 }, { 'GET /api/admin/agents': () => Response.json({ error: 'LEAK-BODY-MARK' }, { status: 403 }) }],
  ];
  for (const [fake, over] of scenarios) {
    const fetch = fakeFetch(over);
    const checks = await runDoctor({ cwd: workdir(), env, exec: fakeExec(fake), fetch });
    const text = formatReport(checks) + JSON.stringify(checks);
    for (const mark of marks) expect(text, mark).not.toContain(mark);
    expect(Object.keys(checks[0]).sort()).toEqual(['fix', 'id', 'message', 'status']);
  }
  // 비밀값은 실제로 요청에 실렸다(위 시험이 헛돌지 않는다).
  const fetch = fakeFetch();
  await runDoctor({ cwd: workdir(), env, exec: fakeExec(), fetch });
  expect(fetch.seen.some((r) => r.headers.get('cf-access-client-secret') === 'LEAK-SECRET-MARK')).toBe(true);
});

it('보고서는 점검마다 한 줄과 요약을 찍고 fail이 있으면 종료 코드 1이다', () => {
  const checks = [
    { id: 'a', status: 'ok' as const, message: '좋음', fix: '' },
    { id: 'b', status: 'fail' as const, message: '나쁨', fix: '이렇게 고친다' },
    { id: 'c', status: 'skip' as const, message: '건너뜀', fix: '' },
  ];
  const text = formatReport(checks);
  expect(text).toContain('[ ok ] a: 좋음');
  expect(text).toContain('[FAIL] b: 나쁨\n       -> 이렇게 고친다');
  expect(text).toContain('요약: ok 1, warn 0, fail 1, skip 1');
  expect(exitCode(checks)).toBe(1);
  expect(exitCode(checks.slice(0, 1))).toBe(0);
});

it('wrangler 출력 앞에 안내 줄이 붙어도 JSON을 읽는다', () => {
  expect(extractJson('update available\n[\n  { "name": "A" }\n]')).toEqual([{ name: 'A' }]);
  expect(extractJson('no json here')).toBeNull();
  expect(OBJECTS_SQL).toMatch(/^SELECT /);
});
