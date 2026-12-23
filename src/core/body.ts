export async function bytesPrefix(source: Request | Response, limit: number) {
  if (!source.body) return { bytes: new Uint8Array(), truncated: false };
  let reader: ReadableStreamBYOBReader | ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = source.body.getReader({ mode: 'byob' });
  } catch {
    reader = source.body.getReader();
  } // Synthetic bodies can use non-byte streams.
  let buffer = new Uint8Array(limit + 1);
  let length = 0;
  try {
    while (length <= limit) {
      if (reader instanceof ReadableStreamBYOBReader) {
        const chunk = await reader.read(buffer.subarray(length));
        // BYOB transfers the backing buffer, including the previously read prefix.
        if (chunk.value) buffer = new Uint8Array(chunk.value.buffer);
        if (chunk.done) break;
        length += chunk.value.byteLength;
      } else {
        const chunk = await reader.read();
        if (chunk.done) break;
        const prefix = chunk.value.subarray(0, buffer.length - length);
        buffer.set(prefix, length);
        length += prefix.length;
      }
    }
    return { bytes: buffer.subarray(0, Math.min(length, limit)), truncated: length > limit };
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function readBoundedBytes(request: Request, limit = 65536) {
  const tooLarge = { ok: false, tooLarge: true } as const;
  if (Number(request.headers.get('content-length')) > limit) return tooLarge;
  const { bytes, truncated } = await bytesPrefix(request, limit);
  return truncated ? tooLarge : ({ ok: true, bytes } as const);
}
