import { vi } from 'vitest';
import { base64url, randomToken } from '../../src/core/crypto';
import type { Env } from '../../src/core/types';
const utf8 = new TextEncoder();
export async function access(algorithm: 'RS256' | 'ES256' = 'RS256') {
  const alg =
    algorithm === 'RS256'
      ? {
          name: 'RSASSA-PKCS1-v1_5',
          hash: 'SHA-256',
          modulusLength: 2048,
          publicExponent: new Uint8Array([1, 0, 1]),
        }
      : { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
  const pair = (await crypto.subtle.generateKey(alg, true, ['sign', 'verify'])) as CryptoKeyPair;
  const env = {
    ACCESS_TEAM_DOMAIN: 'test-' + randomToken().toLowerCase() + '.example',
    ACCESS_AUD: 'aud',
    ALLOWED_HUMAN_EMAIL: 'owner@example.com',
    ACCESS_SERVICE_TOKEN_ID: 'service',
  };
  const claims = {
    iss: 'https://' + env.ACCESS_TEAM_DOMAIN,
    aud: ['aud'],
    exp: Date.now() / 1000 + 60,
    email: env.ALLOWED_HUMAN_EMAIL,
  };
  const exported = await crypto.subtle.exportKey('jwk', pair.publicKey);
  if (!('kty' in exported)) throw new Error('expected JWK');
  const jwk = { ...exported, kid: 'k' };
  const token = async (c: Record<string, unknown> = claims, algName: string = algorithm) => {
    const body = [{ kid: 'k', alg: algName }, c]
      .map((v) => base64url(utf8.encode(JSON.stringify(v))))
      .join('.');
    return (
      body +
      '.' +
      base64url(new Uint8Array(await crypto.subtle.sign(alg, pair.privateKey, utf8.encode(body))))
    );
  };
  return { env, token, jwk, claims };
}

export async function humanHeaders(e: Env) {
  const a = await access('ES256');
  Object.assign(e, a.env);
  vi.stubGlobal('fetch', async () => Response.json({ keys: [a.jwk] }));
  return { 'Cf-Access-Jwt-Assertion': await a.token() };
}
