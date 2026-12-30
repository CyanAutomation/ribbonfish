type BoundedRequestBody =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; reason: "payload too large" | "invalid request body"; status: 400 | 413 };

export async function readBoundedRequestBody(request: Request, maxBytes: number): Promise<BoundedRequestBody> {
  const length = request.headers.get("Content-Length");
  if (length && /^\d+$/.test(length) && Number(length) > maxBytes) {
    return { ok: false, reason: "payload too large", status: 413 };
  }
  if (!request.body) return { ok: true, bytes: new Uint8Array() };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false, reason: "payload too large", status: 413 };
      }
      chunks.push(part.value);
    }
  } catch {
    return { ok: false, reason: "invalid request body", status: 400 };
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes };
}
