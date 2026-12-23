import { decode64 } from './crypto';
import { record, type Env } from './types';

type PublicKey = JsonWebKey & { kid?: string };
const cache = new Map<string, { keys: PublicKey[]; expiry: number }>();
async function loadKeys(issuer: string) {
  const cached = cache.get(issuer);
  if (cached && cached.expiry > Date.now()) return cached.keys;
  const response = await fetch(issuer + '/cdn-cgi/access/certs', {
    redirect: 'manual',
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error('jwks unavailable');
  const { keys } = await response.json<{ keys: PublicKey[] }>();
  cache.set(issuer, { keys, expiry: Date.now() + 300000 });
  return keys;
}
export async function verifyAccess(request: Request, env: Env, keysFor = loadKeys) {
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return false;
  const issuer = 'https://' + env.ACCESS_TEAM_DOMAIN.replace(/^https:\/\//, '').replace(/\/$/, '');
  try {
    const parts = request.headers.get('Cf-Access-Jwt-Assertion')?.split('.');
    if (parts?.length !== 3) return false;
    const parse = (s: string) => record(JSON.parse(new TextDecoder().decode(decode64(s))));
    const header = parse(parts[0]);
    if (typeof header.kid !== 'string' || !['RS256', 'ES256'].includes(String(header.alg))) return false;
    const jwk = (await keysFor(issuer)).find((k) => k.kid === header.kid && (!k.alg || k.alg === header.alg));
    if (!jwk) return false;
    const rsa = header.alg === 'RS256';
    const alg = rsa
      ? { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }
      : { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
    const key = await crypto.subtle.importKey('jwk', jwk, alg, false, ['verify']);
    if (
      !(await crypto.subtle.verify(
        alg,
        key,
        decode64(parts[2]),
        new TextEncoder().encode(parts.slice(0, 2).join('.')),
      ))
    )
      return false;
    const claims = parse(parts[1]);
    const now = Date.now() / 1000;
    return (
      claims.iss === issuer &&
      (Array.isArray(claims.aud) ? claims.aud : [claims.aud]).includes(env.ACCESS_AUD) &&
      typeof claims.exp === 'number' &&
      claims.exp > now &&
      (claims.nbf === undefined || (typeof claims.nbf === 'number' && claims.nbf <= now + 60)) &&
      Boolean(
        (env.ALLOWED_HUMAN_EMAIL && claims.email === env.ALLOWED_HUMAN_EMAIL) ||
        (env.ACCESS_SERVICE_TOKEN_ID && claims.common_name === env.ACCESS_SERVICE_TOKEN_ID),
      )
    );
  } catch {
    return false;
  }
}
