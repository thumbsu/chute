const utf8 = new TextEncoder();

export async function equalTokens(left: string, right: string): Promise<boolean> {
  const hashes = await Promise.all(
    [left, right].map((value) => crypto.subtle.digest('SHA-256', utf8.encode(value))),
  );
  const [a, b] = hashes.map((hash) => new Uint8Array(hash));
  let difference = 0;
  for (let i = 0; i < 32; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

export async function hmac(secret: Uint8Array, data: Uint8Array) {
  const key = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, data));
}

export const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
export const hmacSha256 = hmac;
export const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
export const base64url = (bytes: Uint8Array) =>
  base64(bytes).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
export const decode64 = (s: string) =>
  Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
export const digest = async (s: string) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(s)));
export const sha256Hex = async (s: string) => hex(await digest(s));
export const randomToken = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
export async function signStandardWebhook(secret: string, id: string, ts: string, body: string) {
  return (
    'v1,' + base64(await hmac(decode64(secret.replace(/^whsec_/, '')), utf8.encode([id, ts, body].join('.'))))
  );
}
async function aes(secret: string) {
  const raw = decode64(secret);
  if (raw.byteLength !== 32) throw new Error('invalid encryption key');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
export async function encryptSecret(secret: string, value: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    await aes(secret),
    utf8.encode(value),
  );
  return base64(iv) + '.' + base64(new Uint8Array(encrypted));
}
export async function decryptSecret(secret: string, value: string) {
  const [iv, data] = value.split('.');
  return new TextDecoder().decode(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decode64(iv) }, await aes(secret), decode64(data)),
  );
}
export { verifyAccess } from './access';
