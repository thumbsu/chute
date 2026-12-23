import { access } from './helpers/access';
import { readFileSync, readdirSync } from 'node:fs';
import { join, sep } from 'node:path';
import { afterEach, it, expect, vi } from 'vitest';
import { world } from './helpers/world';
import worker from '../src/index';
import { verifyAccess, base64url, digest, randomToken } from '../src/core/crypto';
import { callbackAddress, fetchNoRedirect } from '../src/core/ssrf';
import { serializeWake } from '../src/core/summary';
import { sweep } from '../src/domain/cron';
import { activeHours } from '../src/domain/policy';
import { addAgent, disableAgent, rotateToken } from '../src/domain/agents';
import { discoveryPaths } from '../src/domain/oauth';
const utf8 = new TextEncoder();
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
it('Worker 소스에서 workerd가 기본 거부하는 redirect 모드를 사용하지 않는다', () => {
  for (const file of readdirSync('src', { recursive: true, withFileTypes: true })) {
    const path = join(file.parentPath, file.name);
    if (!file.isFile() || path.startsWith(join('src', 'cli') + sep)) continue;
    expect(readFileSync(path, 'utf8'), path).not.toMatch(/\bredirect\s*:\s*(['"])error\1/);
  }
});
it('Access JWKS 조회는 302를 따르지 않고 인증을 거부한다', async () => {
  const a = await access('ES256');
  const w = await world();
  const fetch = vi.fn(async () =>
    Response.json({ keys: [a.jwk] }, { status: 302, headers: { Location: 'https://other.example/certs' } }),
  );
  vi.stubGlobal('fetch', fetch);
  const request = new Request('https://chute.example', {
    headers: { 'Cf-Access-Jwt-Assertion': await a.token() },
  });
  expect(await verifyAccess(request, { ...w.e, ...a.env })).toBe(false);
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    a.claims.iss + '/cdn-cgi/access/certs',
    expect.objectContaining({ redirect: 'manual' }),
  );
});
it.each(['ES256', 'RS256'] as const)('Access %s 서명·발급자·대상·시간·주체 검증', async (algorithm) => {
  const a = await access(algorithm),
    w = await world(),
    e = { ...w.e, ...a.env };
  const check = (jwt: string) =>
    verifyAccess(
      new Request('https://x.workers.dev', { headers: { 'Cf-Access-Jwt-Assertion': jwt } }),
      e,
      async () => [a.jwk],
    );
  expect(await check(await a.token())).toBe(true);
  const now = Date.now() / 1000;
  expect(await check(await a.token({ ...a.claims, nbf: now + 10 }))).toBe(true);
  expect(await check(await a.token({ ...a.claims, email: null, common_name: 'service' }))).toBe(true);
  for (const bad of [
    { aud: 'x' },
    { iss: 'x' },
    { exp: 0 },
    { exp: now + 300, nbf: now + 120 },
    { email: 'x' },
  ])
    expect(await check(await a.token({ ...a.claims, ...bad }))).toBe(false);
  expect(await check(await a.token(a.claims, 'none'))).toBe(false);
  const jwt = await a.token(),
    parts = jwt.split('.');
  parts[2] = (parts[2][0] === 'A' ? 'B' : 'A') + parts[2].slice(1);
  expect(await check(parts.join('.'))).toBe(false);
  expect(
    (
      await worker.fetch(
        new Request('https://x.workers.dev/api/admin/agents', {
          headers: { 'Cf-Access-Authenticated-User-Email': e.ALLOWED_HUMAN_EMAIL },
        }),
        e,
      )
    ).status,
  ).toBe(401);
});
it.each(['replay', 'rotate', 'disable', 'expire', 'late replay'])(
  'ChatGPT PKCE 및 갱신 토큰 회전 후 %s',
  async (end) => {
    const w = await world(),
      accessJwt = await access();
    Object.assign(w.e, accessJwt.env);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ keys: [accessJwt.jwk] })),
    );
    for (const path of discoveryPaths) expect((await w.request(path)).status).toBe(200);
    expect(await (await w.request('/.well-known/oauth-authorization-server')).json()).toMatchObject({
      grant_types_supported: ['authorization_code', 'refresh_token'],
    });
    const redirect = 'https://chatgpt.com/callback';
    expect(
      (await w.request('/oauth/register', undefined, { redirect_uris: ['https://invalid.example/cb'] }))
        .status,
    ).toBe(400);
    const { client_id } = await (
      await w.request('/oauth/register', undefined, { redirect_uris: [redirect] })
    ).json<{ client_id: string }>();
    const verifier = randomToken(),
      p = new URLSearchParams({
        client_id,
        redirect_uri: redirect,
        response_type: 'code',
        state: 'return',
        code_challenge_method: 'S256',
        code_challenge: base64url(await digest(verifier)),
      });
    expect((await w.request('/oauth/authorize?' + p)).status).toBe(401);
    const headers = { 'Cf-Access-Jwt-Assertion': await accessJwt.token(), origin: 'https://chute.example' };
    const page = await w.request('/oauth/authorize?' + p, undefined, undefined, headers);
    const html = await page.text();
    expect(html.match(/name="resource"/g)).toHaveLength(1);
    expect(html).toContain('name="resource" value="https://chute.example/mcp"');
    expect(w.count('oauth_codes')).toBe(0);
    const form = (path: string, params: URLSearchParams, h: Record<string, string> = {}) =>
      worker.fetch(
        new Request('https://chute.example' + path, { method: 'POST', headers: h, body: params.toString() }),
        w.e,
      );
    p.set('agent_id', 'dot');
    for (const origin of [undefined, 'null', 'https://foreign.example']) {
      const bad = await form('/oauth/authorize', p, {
        'Cf-Access-Jwt-Assertion': headers['Cf-Access-Jwt-Assertion'],
        ...(origin ? { origin } : {}),
      });
      expect(bad.status).toBe(403);
      expect(await bad.json()).toEqual({ error: 'invalid_origin' });
    }
    async function invalidTarget(path: string, params: URLSearchParams) {
      for (const resource of ['', 'https://other.example/mcp']) {
        const invalid = new URLSearchParams(params);
        invalid.set('resource', resource);
        const res = await form(path, invalid, headers);
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'invalid_target' });
      }
    }
    await invalidTarget('/oauth/authorize', p);
    const approval = await form('/oauth/authorize', p, headers);
    for (const response of [page, approval]) {
      expect(response.headers.get('Referrer-Policy')).toBe('same-origin');
      expect(
        response.headers
          .get('Content-Security-Policy')
          ?.split('; ')
          .find((x) => x.startsWith('form-action')),
      ).toBe("form-action 'self' https://chatgpt.com");
    }
    const location = approval.headers.get('location');
    expect(location).toBeTruthy();
    const url = new URL(location!);
    expect(url.searchParams.get('state')).toBe('return');
    const exchange = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id,
      redirect_uri: redirect,
      code: url.searchParams.get('code')!,
      code_verifier: randomToken(),
    });
    expect((await form('/oauth/token', exchange)).status).toBe(400);
    exchange.set('code_verifier', verifier);
    await invalidTarget('/oauth/token', exchange);
    const [one, two] = await Promise.all([form('/oauth/token', exchange), form('/oauth/token', exchange)]);
    expect([one.status, two.status].sort()).toEqual([200, 400]);
    type Pair = { access_token: string; refresh_token: string; expires_in: number };
    const initial = await (one.ok ? one : two).json<Pair>();
    const refresh = (token: string) =>
      form(
        '/oauth/token',
        new URLSearchParams({
          grant_type: 'refresh_token',
          client_id,
          refresh_token: token,
        }),
      );
    expect(initial.expires_in).toBe(3600);
    await invalidTarget(
      '/oauth/token',
      new URLSearchParams({ grant_type: 'refresh_token', client_id, refresh_token: initial.refresh_token }),
    );
    const start = Date.now();
    if (end === 'late replay') vi.spyOn(Date, 'now').mockReturnValue(start + 29 * 86400000);
    const earliestExpiry = Date.now() + 30 * 86400000;
    const rotated = await (await refresh(initial.refresh_token)).json<Pair>();
    expect(rotated.refresh_token).toBeTruthy();
    expect(rotated.refresh_token).not.toBe(initial.refresh_token);
    const { access_token } = rotated;
    const rpc = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2026-07-28' } };
    expect(await (await w.request('/mcp', access_token, rpc)).json()).toMatchObject({
      result: { protocolVersion: '2026-07-28' },
    });
    for (const [path, data] of [
      ['/api/agent/inbox', undefined],
      ['/api/agent/report', {}],
      ['/guide/dot', undefined],
      ['/g/' + access_token + '/inbox', undefined],
    ] as const) {
      const res = await w.request(path, access_token, data);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'forbidden' });
    }
    if (end === 'late replay') {
      vi.spyOn(Date, 'now').mockReturnValue(start + 31 * 86400000);
      await sweep(w.e, []);
      expect(w.count('oauth_refresh_tokens')).toBe(2);
    }
    if (end === 'expire') {
      const expiry = w.sqlite.prepare('SELECT MAX(expires_at) AS ts FROM oauth_refresh_tokens').get()!;
      expect(Number(expiry.ts)).toBeGreaterThanOrEqual(earliestExpiry);
      expect(Number(expiry.ts)).toBeLessThanOrEqual(Date.now() + 30 * 86400000);
      await sweep(w.e, [], Number(expiry.ts));
    } else {
      if (end === 'rotate') await rotateToken(w.e, 'dot');
      if (end === 'disable') await disableAgent(w.e, 'dot');
      if (end === 'replay' || end === 'late replay') {
        const replay = await refresh(initial.refresh_token);
        expect(replay.status).toBe(400);
        expect(await replay.json()).toEqual({ error: 'invalid_grant' });
      }
      expect(w.count('oauth_refresh_tokens', 'revoked_at IS NULL')).toBe(0);
      expect(await (await refresh(rotated.refresh_token)).json()).toEqual({ error: 'invalid_grant' });
      expect((await w.request('/mcp', rotated.access_token, rpc)).status).toBe(401);
      await sweep(w.e, []);
    }
    expect(w.count('oauth_refresh_tokens')).toBe(0);
    expect(await (await refresh(rotated.refresh_token)).json()).toEqual({ error: 'invalid_grant' });
    for (const token of [initial.access_token, rotated.access_token])
      expect((await w.request('/mcp', token, rpc)).status).toBe(401);
  },
);
it('뮤즈 초기화·도구 조회·빈 inbox와 RPC 경계', async () => {
  const w = await world('mcp_pull'),
    call = (p: Record<string, unknown>) => w.request('/mcp', w.lead.token, { jsonrpc: '2.0', ...p });
  expect(
    await (await call({ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } })).json(),
  ).toMatchObject({ result: { protocolVersion: '2025-11-25' } });
  expect((await call({ method: 'notifications/initialized' })).status).toBe(202);
  expect(await (await call({ method: 'tools/list', id: 2 })).json()).toMatchObject({
    result: { tools: expect.arrayContaining([expect.objectContaining({ name: 'report' })]) },
  });
  const listing = await (
    await call({ method: 'tools/list', id: 2 })
  ).json<{ result: { tools: { description: string }[] } }>();
  for (const tool of listing.result.tools) expect(tool.description.trim().length).toBeGreaterThan(0);
  expect(await (await w.request('/guide/muse', w.lead.token)).text()).toContain('claim → complete');
  const before = w.sqlite.prepare('SELECT total_changes() AS n').get();
  const res = await (
    await call({ method: 'tools/call', id: 3, params: { name: 'inbox' } })
  ).json<{ result: { content: { text: string }[] } }>();
  expect(res.result.content[0].text).toBe('{"work":0}');
  expect(w.sqlite.prepare('SELECT total_changes() AS n').get()).toEqual(before);
  for (const id of [1, {}, Number.MAX_SAFE_INTEGER + 1])
    expect(await (await call({ id, method: 'notifications/initialized' })).json()).toMatchObject({
      error: { code: -32600 },
    });
  expect((await call({ id: 1, method: 'x'.repeat(65536) })).status).toBe(413);
  expect((await w.request('/api/agent/missing')).status).toBe(404);
});
it.each([
  'http://example.com',
  'https://a@public.example',
  'https://x.example:8080',
  'https://127.0.0.1',
  'https://100.64.1.2',
  'https://[::ffff:7f00:1]',
  'https://2130706433',
  'https://0x08080808',
  'https://192.168.1.1',
  'https://169.254.1.2',
  'https://224.1.1.1',
])('콜백 거부 %s', (u) => expect(callbackAddress(u)).toBeUndefined());
it('리다이렉트를 따르지 않는다', async () => {
  const fetch = vi.fn(
    async () => new Response(null, { status: 302, headers: { Location: 'https://localhost/' } }),
  );
  vi.stubGlobal('fetch', fetch);
  await expect(fetchNoRedirect('https://public.example')).rejects.toThrow('redirect');
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    'https://public.example/',
    expect.objectContaining({ redirect: 'manual' }),
  );
});
it('UTF-8 깨움 상한에 맞춰 멀티바이트 요약을 자르고 나머지 결과 수를 보존한다', () => {
  const body = serializeWake(
    'batch',
    Array.from({ length: 25 }, (_, i) => ({ id: i, title: '한'.repeat(128), summary: '😀'.repeat(70000) })),
  );
  expect(utf8.encode(body).length).toBeLessThanOrEqual(200 * 1024);
  const data = JSON.parse(body);
  expect(data.truncated).toBe(true);
  expect(data.results[0].id).toBe(0);
  expect(data.more).toBe(25 - data.results.length);
});
it('만료·폐기·비활성 OAuth 토큰과 다른 비서의 안내서는 거부된다', async () => {
  const w = await world();
  const token = randomToken(),
    hash = Buffer.from(await digest(token)).toString('hex');
  w.sqlite.prepare("INSERT INTO oauth_clients VALUES('c','client','[]','none',0)").run();
  w.sqlite
    .prepare("INSERT INTO oauth_tokens VALUES(?,'c','dot','chute',?,NULL,0,'f','https://chute.example/mcp')")
    .run(hash, Date.now() - 1);
  expect((await w.request('/api/agent/inbox', token)).status).toBe(401);
  w.sqlite.prepare('UPDATE oauth_tokens SET expires_at=?,revoked_at=1').run(Date.now() + 60000);
  expect((await w.request('/api/agent/inbox', token)).status).toBe(401);
  w.sqlite.exec("UPDATE agents SET enabled=0 WHERE id='dot'; UPDATE oauth_tokens SET revoked_at=NULL");
  expect((await w.request('/api/agent/inbox', token)).status).toBe(401);
  expect((await w.request('/guide/dot', w.lead.token)).status).toBe(403);
  expect((await w.request('/guide/muse', w.lead.token)).status).toBe(200);
});
it('Access 서비스 토큰 CLI가 비서 추가·승격·사람 지시·메시지·취소를 API로 처리한다', async () => {
  const w = await world(),
    a = await access('ES256');
  Object.assign(w.e, a.env);
  const jwt = await a.token({ ...a.claims, email: null, common_name: 'service' });
  vi.stubGlobal('fetch', async () => Response.json({ keys: [a.jwk] }));
  const { buildCliRequest } = await import('../src/cli/chute');
  async function run(...args: string[]) {
    const req = buildCliRequest(args, {
      CF_ACCESS_CLIENT_ID: 'fixture-client',
      CHUTE_URL: 'https://chute.example',
      CHUTE_IDEMPOTENCY_KEY: 'cli-key',
    });
    expect(new URL(req.url).origin).toBe('https://chute.example');
    expect(req.headers.get('CF-Access-Client-Id')).toBe('fixture-client');
    req.headers.set('Cf-Access-Jwt-Assertion', jwt);
    return (await worker.fetch(req, w.e)).json<Record<string, string>>();
  }
  expect(await run('add', 'new', 'rest')).toMatchObject({ id: 'new', token: expect.any(String) });
  expect(await run('leader', 'new')).toMatchObject({ error: 'not_leader_eligible' });
  await run('eligible', 'new', '1');
  expect(await run('leader', 'new')).toMatchObject({ id: 'new', changed: true });
  const t = await run('task', '@new', '작업');
  expect(await run('task', '@new', '재시도')).toEqual(t);
  expect(await run('msg', t.threadId, '추가')).toHaveProperty('id');
  expect(await run('cancel', t.id)).toMatchObject({ status: 'cancelled' });
  expect(w.count('tickets')).toBe(1);
  expect(w.count('messages')).toBe(1);
});

it('등록 URI 크기, 시간당 등록 수, 전체 클라이언트 상한을 적용한다', async () => {
  const w = await world();
  const uri = 'https://chatgpt.com/cb';
  const register = (uris: string[]) => w.request('/oauth/register', undefined, { redirect_uris: uris });
  for (const invalid of [[uri + 'a'.repeat(256)], Array(5).fill(uri), [uri + '\t']])
    expect((await register(invalid)).status).toBe(400);
  for (let i = 0; i < 10; i++) expect((await register([uri])).status).toBe(201);
  const limited = await register([uri]);
  expect(limited.status).toBe(429);
  expect(await limited.json()).toEqual({ error: 'too_many_clients' });
  w.sqlite.exec('UPDATE oauth_clients SET created_at=0');
  for (let i = 0; i < 54; i++)
    w.sqlite.prepare("INSERT INTO oauth_clients VALUES(?,'c','[]','none',0)").run(String(i));
  expect((await register([uri])).status).toBe(429);
});

it('sweep은 하루 지난 클라이언트 중 참조가 없는 것만 정리한다', async () => {
  const w = await world();
  const now = Date.now();
  const client = w.sqlite.prepare("INSERT INTO oauth_clients VALUES(?,'c','[]','none',?)");
  client.run('old', now - 86400000);
  client.run('live', 0);
  client.run('recent', now - 86400000 + 1);
  w.sqlite
    .prepare(
      "INSERT INTO oauth_tokens VALUES('hash','live','dot','chute',?,NULL,0,'family','https://chute.example/mcp')",
    )
    .run(now + 1);
  await sweep(w.e, [], now);
  expect(w.sqlite.prepare('SELECT client_id FROM oauth_clients ORDER BY client_id').all()).toEqual([
    { client_id: 'live' },
    { client_id: 'recent' },
  ]);
});

it('시간당 배정 한도는 부모와 하위를 합산하고 배정·보고 재전송을 허용한다', async () => {
  const w = await world();
  const policy = w.sqlite.prepare('UPDATE agents SET policy=? WHERE id=?');
  policy.run('{"max_per_hour":1}', 'muse');
  policy.run('{"max_per_hour":1}', 'dot');
  const assign = (key: string) =>
    w.request('/api/agent/dispatch', w.lead.token, {
      idempotencyKey: key,
      children: [{ to: 'dot', title: '작업' }],
    });
  expect((await assign('first')).status).toBe(429);
  expect(w.count('tickets')).toBe(0);
  policy.run('{"max_per_hour":2}', 'muse');
  expect((await assign('first')).status).toBe(200);
  expect((await assign('first')).status).toBe(200);
  expect((await assign('second')).status).toBe(429);
  expect(w.count('tickets')).toBe(2);
  const report = (key: string) =>
    w.request('/api/agent/report', w.work.token, { summary: '보고', idempotencyKey: key });
  expect((await report('first')).status).toBe(200);
  expect((await report('first')).status).toBe(200);
  expect((await report('second')).status).toBe(429);
  expect(w.count('results')).toBe(1);
});

it('개별 발송과 종료 전이도 결과를 쓰는 경우에만 한도를 소비한다', async () => {
  const w = await world();
  w.sqlite.exec(`UPDATE agents SET policy='{"max_per_hour":1}'`);
  const send = (key: string, to = 'dot') =>
    w.request('/api/agent/tickets', w.lead.token, { to, title: '작업', idempotencyKey: key });
  const ticket = await (await send('one')).json<{ id: string }>();
  expect((await send('one')).status).toBe(200);
  expect((await send('two')).status).toBe(429);
  expect((await send('bad', 'missing')).status).toBe(400);
  await w.request('/api/agent/report', w.work.token, { summary: '보고', idempotencyKey: 'report' });
  const close = (action: string) => w.request('/api/agent/' + action, w.work.token, ticket);
  expect(await (await close('complete')).json()).toMatchObject({ error: 'not_claimed' });
  expect((await close('claim')).status).toBe(200);
  expect((await close('complete')).status).toBe(429);
  expect((await close('fail')).status).toBe(429);
  const cancel = () => w.request('/api/agent/tickets/' + ticket.id + '/cancel', w.lead.token, {});
  expect((await cancel()).status).toBe(200);
  expect((await cancel()).status).toBe(200);
  expect(await (await close('complete')).json()).toMatchObject({ error: 'closed' });
  expect(w.count('results')).toBe(1);
});

it('활동 시간 배열은 등록 시 거부하고 저장된 배열은 시간 제한 없이 처리한다', async () => {
  const w = await world();
  const hours = ['08-23'];
  await expect(addAgent(w.e, { id: 'new', transport: 'rest', policy: { active_hours: hours } })).rejects
    .toMatchObject({ status: 400, message: 'invalid_hours' });
  expect(activeHours(hours as unknown as string, Date.now())).toBe(true);
});
