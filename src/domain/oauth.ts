import { base64url, digest, randomToken, sha256Hex } from '../core/crypto';
import { atomic, rows, stmt } from '../core/db';
import { Fault, record, required, type Env } from '../core/types';
import { readBoundedBytes } from '../core/body';

export const discoveryPaths = [
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/mcp',
  '/.well-known/oauth-authorization-server',
  '/.well-known/oauth-authorization-server/mcp',
  '/.well-known/openid-configuration',
];
const scope = 'chute';
const expectedResource = (origin: string) => origin + '/mcp';
function resolveResource(origin: string, value: string | null) {
  const target = expectedResource(origin);
  if (value !== null && value !== target) throw new Fault(400, 'invalid_target');
  return target;
}
function metadata(path: string, origin: string) {
  if (path.includes('protected-resource'))
    return {
      resource: expectedResource(origin),
      authorization_servers: [origin],
      scopes_supported: [scope],
      bearer_methods_supported: ['header'],
    };
  return {
    issuer: origin,
    authorization_endpoint: origin + '/oauth/authorize',
    token_endpoint: origin + '/oauth/token',
    registration_endpoint: origin + '/oauth/register',
    grant_types_supported: ['authorization_code', 'refresh_token'],
    response_types_supported: ['code'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [scope],
  };
}
async function register(e: Env, raw: string) {
  const p = record(JSON.parse(raw));
  const allowed = (e.OAUTH_REDIRECT_ORIGINS ?? 'https://chatgpt.com,https://chat.openai.com')
    .split(',')
    .map((x) => x.trim());
  if (
    !Array.isArray(p.redirect_uris) ||
    !p.redirect_uris.length ||
    p.redirect_uris.length > 4 ||
    p.redirect_uris.some((s) => {
      if (typeof s !== 'string' || s.length > 256 || /\p{Cc}/u.test(s) || !URL.canParse(s)) return true;
      const url = new URL(s);
      return (
        url.protocol !== 'https:' ||
        !allowed.includes(url.origin) ||
        url.username ||
        url.password ||
        s.includes('#')
      );
    })
  )
    throw new Fault(400, 'invalid_redirect_uri');
  if (p.token_endpoint_auth_method !== undefined && p.token_endpoint_auth_method !== 'none')
    throw new Fault(400, 'invalid_client_metadata');
  const client_id = randomToken(),
    client_name = String(p.client_name ?? 'chute client')
      .trim()
      .slice(0, 100);
  const now = Date.now();
  const inserted = await stmt(
    e,
    'INSERT INTO oauth_clients SELECT ?,?,?,?,? WHERE (SELECT count(*) FROM oauth_clients)<64 AND (SELECT count(*) FROM oauth_clients WHERE created_at>?)<10',
    client_id,
    client_name,
    JSON.stringify(p.redirect_uris),
    'none',
    now,
    now - 3600000,
  ).run();
  if (!inserted.meta.changes) throw new Fault(429, 'too_many_clients');
  return Response.json(
    { client_id, client_name, redirect_uris: p.redirect_uris, token_endpoint_auth_method: 'none' },
    { status: 201 },
  );
}
const escapeHtml = (s: string) =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
async function authorizeClient(e: Env, req: Request, p: URLSearchParams) {
  const target = resolveResource(new URL(req.url).origin, p.get('resource'));
  const client = required(p.get('client_id'), 'client_id'),
    redirect = required(p.get('redirect_uri'), 'redirect_uri');
  const row = await stmt(
    e,
    'SELECT redirect_uris_json,client_name FROM oauth_clients WHERE client_id=?',
    client,
  ).first<{ redirect_uris_json: string; client_name: string }>();
  if (!row || !JSON.parse(row.redirect_uris_json).includes(redirect))
    throw new Fault(400, 'invalid_redirect_uri');
  const challenge = required(p.get('code_challenge'), 'code_challenge');
  if (
    p.get('response_type') !== 'code' ||
    p.get('code_challenge_method') !== 'S256' ||
    !/^[\w-]{43}$/.test(challenge) ||
    (p.has('scope') && p.get('scope') !== scope)
  )
    throw new Fault(400, 'invalid_request');
  const headers = {
    'Content-Security-Policy': `default-src 'none'; form-action 'self' ${new URL(redirect).origin}; frame-ancestors 'none'; base-uri 'none'`,
    'Referrer-Policy': 'same-origin',
    'Cache-Control': 'no-store',
  };
  if (req.method === 'GET') {
    const agents = await rows<{ id: string }>(
      stmt(e, "SELECT id FROM agents WHERE enabled=1 AND transport IN ('mcp_pull','mcp_events')"),
    );
    const fields = [
      'client_id',
      'redirect_uri',
      'response_type',
      'code_challenge',
      'code_challenge_method',
      'state',
      'scope',
    ]
      .filter((k) => p.has(k))
      .map((k) => '<input type="hidden" name="' + k + '" value="' + escapeHtml(p.get(k) ?? '') + '">')
      .join('');
    const options = agents.map((a) => '<option>' + escapeHtml(a.id) + '</option>').join('');
    return new Response(
      '<!doctype html><meta charset=utf-8><title>chute 연결 승인</title><h1>비서 연결 승인</h1><p>' +
        escapeHtml(row.client_name) +
        ' · ' +
        escapeHtml(redirect) +
        '</p><form method="post" action="/oauth/authorize">' +
        fields +
        '<input type="hidden" name="resource" value="' +
        escapeHtml(target) +
        '">' +
        '<label>연결할 비서 <select name="agent_id">' +
        options +
        '</select></label> <button>연결 승인</button></form>',
      { headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' } },
    );
  }
  const origin = req.headers.get('origin');
  if (origin !== new URL(req.url).origin) throw new Fault(403, 'invalid_origin');
  const code = randomToken();
  const insert = await stmt(
    e,
    `INSERT INTO oauth_codes(code_hash,client_id,agent_id,redirect_uri,scope,code_challenge,code_challenge_method,expires_at,resource)
    SELECT ?,?,id,?,?,?,'S256',?,? FROM agents WHERE id=? AND enabled=1 AND transport IN ('mcp_pull','mcp_events')`,
    await sha256Hex(code),
    client,
    redirect,
    scope,
    challenge,
    Date.now() + 60000,
    target,
    p.get('agent_id'),
  ).run();
  if (!insert.meta.changes) throw new Fault(400, 'invalid_agent');
  const url = new URL(redirect);
  url.searchParams.set('code', code);
  if (p.has('state')) url.searchParams.set('state', p.get('state') ?? '');
  return new Response(null, {
    status: 303,
    headers: { ...headers, Location: url.href },
  });
}
async function exchange(e: Env, req: Request, p: URLSearchParams) {
  const grant = p.get('grant_type');
  if (grant !== 'authorization_code' && grant !== 'refresh_token')
    throw new Fault(400, 'unsupported_grant_type');
  const target = resolveResource(new URL(req.url).origin, p.get('resource'));
  const client = required(p.get('client_id'), 'client_id');
  const now = Date.now();
  const access = randomToken(),
    refresh = randomToken();
  const accessHash = await sha256Hex(access),
    refreshHash = await sha256Hex(refresh);
  const ops: D1PreparedStatement[] = [];
  const active =
    "agent_id IN (SELECT id FROM agents WHERE enabled=1 AND scope='full' AND transport IN ('mcp_pull','mcp_events'))";
  let source: string;
  let args: string[];
  if (grant === 'authorization_code') {
    const verifier = required(p.get('code_verifier'), 'code_verifier');
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) throw new Fault(400, 'invalid_grant');
    const hash = await sha256Hex(required(p.get('code'), 'code'));
    ops.push(
      stmt(
        e,
        `UPDATE oauth_codes SET used_at=?,redemption_nonce=? WHERE code_hash=? AND client_id=?
      AND redirect_uri=? AND code_challenge=? AND used_at IS NULL AND expires_at>? AND resource=? AND ${active}`,
        now,
        refreshHash,
        hash,
        client,
        p.get('redirect_uri'),
        base64url(await digest(verifier)),
        now,
        target,
      ),
    );
    source =
      'SELECT ? AS family_id, client_id, agent_id, resource FROM oauth_codes WHERE code_hash=? AND redemption_nonce=?';
    args = [crypto.randomUUID(), hash, refreshHash];
  } else {
    const hash = await sha256Hex(required(p.get('refresh_token'), 'refresh_token'));
    const replay =
      'SELECT family_id FROM oauth_refresh_tokens WHERE token_hash=? AND client_id=? AND used_at IS NOT NULL';
    for (const table of ['oauth_tokens', 'oauth_refresh_tokens'])
      ops.push(
        stmt(
          e,
          `UPDATE ${table} SET revoked_at=? WHERE revoked_at IS NULL AND family_id IN (${replay})`,
          now,
          hash,
          client,
        ),
      );
    ops.push(
      stmt(
        e,
        `UPDATE oauth_refresh_tokens SET used_at=?, replaced_by_hash=? WHERE token_hash=? AND client_id=?
      AND used_at IS NULL AND revoked_at IS NULL AND expires_at>? AND resource=? AND ${active}`,
        now,
        refreshHash,
        hash,
        client,
        now,
        target,
      ),
    );
    source =
      'SELECT family_id, client_id, agent_id, resource FROM oauth_refresh_tokens WHERE token_hash=? AND replaced_by_hash=?';
    args = [hash, refreshHash];
  }
  ops.push(
    stmt(
      e,
      `INSERT INTO oauth_refresh_tokens(token_hash,family_id,client_id,agent_id,resource,expires_at)
    SELECT ?,family_id,client_id,agent_id,resource,? FROM (${source})`,
      refreshHash,
      now + 30 * 86400000,
      ...args,
    ),
  );
  ops.push(
    stmt(
      e,
      `INSERT INTO oauth_tokens(token_hash,family_id,client_id,agent_id,resource,scope,expires_at,created_at)
    SELECT ?, family_id, client_id, agent_id, resource, ?, ?, ? FROM oauth_refresh_tokens WHERE token_hash=?`,
      accessHash,
      scope,
      now + 3600000,
      now,
      refreshHash,
    ),
  );
  const issued = await atomic(e, ops);
  if (!issued[issued.length - 1].meta.changes) throw new Fault(400, 'invalid_grant');
  return Response.json(
    { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: 3600, scope },
    { headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' } },
  );
}
export async function oauth(req: Request, e: Env) {
  const url = new URL(req.url);
  if (discoveryPaths.includes(url.pathname)) return Response.json(metadata(url.pathname, url.origin));
  const bytes = await readBoundedBytes(req);
  if (!bytes.ok) throw new Fault(413, 'too_large');
  const raw = new TextDecoder().decode(bytes.bytes);
  if (url.pathname === '/oauth/register') return register(e, raw);
  const params = req.method === 'GET' ? url.searchParams : new URLSearchParams(raw);
  if (url.pathname === '/oauth/token') return exchange(e, req, params);
  return authorizeClient(e, req, params);
}
