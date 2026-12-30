// Input size caps and schema guards. Unbounded inputs are both a memory risk and a token-cost risk,
// so every route enforces a streaming byte cap before parsing JSON and strict field ceilings before
// calling any upstream LLM vendor.

export const MAX_TEXT_BODY_BYTES = 64 * 1024;
export const MAX_VISION_BODY_BYTES = 6 * 1024 * 1024; // ~4.5 MB JPEG/PNG as a base64 data URL
export const MAX_VISION_DATA_URL_CHARS = 5_800_000;

export class LimitError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'LimitError';
    this.status = status;
  }
}

/**
 * Reads a JSON object body while enforcing a streaming byte ceiling.
 * Safe against chunked transfer-encoding payloads that omit or under-report Content-Length.
 */
export async function readJsonLimited(req: Request, maxBytes: number): Promise<Record<string, unknown>> {
  const declared = Number(req.headers.get('Content-Length') ?? '0');
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new LimitError(413, `Request body exceeds ${maxBytes} bytes`);
  }

  let text: string;
  if (req.body) {
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new LimitError(413, `Request body exceeds ${maxBytes} bytes`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    text = new TextDecoder().decode(merged);
  } else {
    text = await req.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new LimitError(413, `Request body exceeds ${maxBytes} bytes`);
    }
  }

  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new LimitError(400, 'Request body must be a JSON object');
  }
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export function validateSummarize(body: Record<string, unknown>): void {
  const text = str(body['text']).trim();
  const messages = body['messages'];
  const hasMessages = Array.isArray(messages) && messages.length > 0;

  if (!text && !hasMessages) {
    throw new LimitError(400, 'Either non-empty text or a non-empty messages array is required');
  }
  if (text.length > 20_000) {
    throw new LimitError(413, 'text exceeds 20,000 characters');
  }
  if (messages !== undefined) {
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new LimitError(400, 'messages must be a non-empty array');
    }
    if (messages.length > 30) {
      throw new LimitError(413, 'Too many messages (max 30)');
    }
    let total = 0;
    for (const m of messages) {
      const content = str((m as Record<string, unknown>)?.['content'] ?? (m as Record<string, unknown>)?.['body']);
      if (content.length > 4_000) throw new LimitError(413, 'A message exceeds 4,000 characters');
      total += content.length;
    }
    if (total > 20_000) throw new LimitError(413, 'Message thread exceeds 20,000 characters');
  }

  const maxBullets = body['max_bullets'];
  if (maxBullets !== undefined) {
    if (typeof maxBullets !== 'number' || !Number.isInteger(maxBullets) || maxBullets < 1 || maxBullets > 10) {
      throw new LimitError(400, 'max_bullets must be an integer between 1 and 10');
    }
  }
  if (str(body['tone']).length > 60) throw new LimitError(413, 'tone exceeds 60 characters');
  if (str(body['instructions']).length > 1_000) throw new LimitError(413, 'instructions exceeds 1,000 characters');
}

export function validateClassify(body: Record<string, unknown>): void {
  const text = str(body['text']).trim();
  if (!text) throw new LimitError(400, 'text is required');
  if (text.length > 10_000) throw new LimitError(413, 'text exceeds 10,000 characters');

  const labels = body['labels'];
  if (labels !== undefined) {
    if (!Array.isArray(labels) || labels.length < 2) {
      throw new LimitError(400, 'labels must be an array of at least 2 category strings');
    }
    if (labels.length > 25) throw new LimitError(413, 'Too many labels (max 25)');
    for (const label of labels) {
      if (typeof label !== 'string' || !label.trim()) {
        throw new LimitError(400, 'Each label must be a non-empty string');
      }
      if (label.length > 60) throw new LimitError(413, 'A label exceeds 60 characters');
    }
  }
  if (str(body['instructions']).length > 1_000) throw new LimitError(413, 'instructions exceeds 1,000 characters');
}

export function validateExtractStructured(body: Record<string, unknown>): void {
  const text = str(body['text']).trim();
  if (!text) throw new LimitError(400, 'text is required');
  if (text.length > 20_000) throw new LimitError(413, 'text exceeds 20,000 characters');
  validateFieldsArray(body['fields']);
  if (str(body['instructions']).length > 1_000) throw new LimitError(413, 'instructions exceeds 1,000 characters');
}

export function validateExtractImage(body: Record<string, unknown>): {
  imageDataUrl: string;
  fields: string[];
  instructions: string;
} {
  const url = body['image_data_url'];
  if (typeof url !== 'string' || !/^data:image\/(jpeg|png);base64,/.test(url)) {
    throw new LimitError(400, 'image_data_url must be a JPEG or PNG data: URL');
  }
  if (url.length > MAX_VISION_DATA_URL_CHARS) {
    throw new LimitError(413, 'Image is too large');
  }
  const fields = validateFieldsArray(body['fields']);
  const instructions = str(body['instructions']).trim();
  if (instructions.length > 1_000) throw new LimitError(413, 'instructions exceeds 1,000 characters');
  return { imageDataUrl: url, fields, instructions };
}

function validateFieldsArray(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new LimitError(400, 'fields must be a non-empty array of field names');
  }
  if (raw.length > 30) throw new LimitError(413, 'Too many fields (max 30)');
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new LimitError(400, 'Each field name must be a non-empty string');
    }
    if (item.length > 80) throw new LimitError(413, 'A field name exceeds 80 characters');
    out.push(item.trim());
  }
  return out;
}

/** Constant-time string comparison for shared secrets. */
export function safeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  const maxLen = Math.max(ea.length, eb.length);
  for (let i = 0; i < maxLen; i++) {
    diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  }
  return diff === 0;
}
