// Normalize IPv4 spellings with the WHATWG parser before inspecting octets.
// This probe accepts DNS names and public IPv4 only, on the default TLS port.
export function callbackAddress(value: unknown): URL | undefined {
  if (typeof value !== 'string') return;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return;
  const authority = /^https:\/\/([^/?#]+)/.exec(value)?.[1];
  if (authority !== url.hostname && authority !== url.hostname + ':443') return;
  if (/[\\\s]/.test(value) || url.hash || url.hostname.endsWith('.')) return;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (
    !host.includes('.') ||
    host.startsWith('[') ||
    /(^|\.)(localhost|local|internal|localdomain|lan|home\.arpa)$/.test(host)
  )
    return;
  if (host === 'metadata.google' || host === 'metadata.goog' || host.endsWith('.svc.cluster.local')) return;
  if (!host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b, c] = host.split('.').map(Number);
    if (
      [0, 10, 127].includes(a) ||
      a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)
    )
      return;
  }
  return url;
}
export async function fetchNoRedirect(value: string, init: RequestInit = {}) {
  const target = callbackAddress(value);
  if (!target) throw new Error('invalid_callback');
  const response = await fetch(target.href, {
    ...init,
    redirect: 'manual',
    signal: AbortSignal.timeout(10000),
  });
  if (response.status >= 300 && response.status < 400) throw new Error('callback_redirect');
  return response;
}
