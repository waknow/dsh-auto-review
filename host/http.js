/** Small HTTP helpers for the auto-review plugin routes. */

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
};

export async function readJsonBody(req, maxBytes = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new Error('body too large');
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  // Empty body is distinct from the JSON literal null/false/0/"".
  if (text === '') return undefined;
  return JSON.parse(text);
}

export function writeJson(res, status, body) {
  let payload;
  try {
    payload = JSON.stringify(body);
  } catch {
    payload = JSON.stringify({ ok: false, error: { code: 'internal', message: 'unserializable response' } });
  }
  res.writeHead(status, JSON_HEADERS);
  res.end(payload);
}

export function writeOk(res, value) {
  writeJson(res, 200, { ok: true, value });
}

export function writeError(res, code, message, status = 200) {
  writeJson(res, status, { ok: false, error: { code, message } });
}

export function isSameOrigin(req) {
  const origin = req.headers?.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    const host = req.headers?.host;
    if (!host) return true;
    return parsed.host === host;
  } catch {
    return false;
  }
}
