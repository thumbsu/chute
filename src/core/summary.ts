export const summary = (s: string) =>
  s
    .split(/\r\n|[\r\n]/)
    .slice(0, 5)
    .join('\n');
export function normalizeReport(text: string, detail: string) {
  const lines = text.split(/\r\n|[\r\n]/);
  return {
    summary: lines.slice(0, 5).join('\n'),
    detail: [...lines.slice(5), detail].filter(Boolean).join('\n'),
  };
}
const size = (text: string) => new TextEncoder().encode(text).length;
const limit = 200 * 1024;
export function serializeWake(
  eventId: string,
  items: Record<string, unknown>[],
  wakeIds: string[] = [],
  total = items.length,
) {
  const results: Record<string, unknown>[] = [];
  let truncated = false;
  const render = () =>
    JSON.stringify({
      eventType: 'chute.wake',
      eventId,
      batchId: eventId,
      wakeIds,
      results,
      truncated: truncated || results.length < total,
      more: total - results.length,
    });
  if (size(render()) > limit) {
    wakeIds = [];
    truncated = true;
  }
  for (const item of items.slice(0, 20)) {
    const row = { ...item };
    results.push(row);
    if (size(render()) <= limit) continue;
    truncated = true;
    for (const key of ['summary', 'title']) {
      if (typeof row[key] !== 'string') continue;
      const chars = Array.from(row[key]);
      let low = 0,
        high = chars.length;
      while (low < high) {
        const n = Math.ceil((low + high) / 2);
        row[key] = chars.slice(0, n).join('');
        if (size(render()) <= limit) low = n;
        else high = n - 1;
      }
      row[key] = chars.slice(0, low).join('');
      if (size(render()) <= limit) break;
    }
    if (size(render()) > limit) {
      results.pop();
      break;
    }
  }
  return render();
}
