// Server-owned task prompt templates. Callers select a named task route rather than passing arbitrary
// system prompts, preventing prompt-injection abuse of the proxy's API keys.

export const SUMMARIZE_SYSTEM_PROMPT = [
  'You are a concise, accurate summarization assistant.',
  'Summarize the provided text or message thread faithfully without inventing facts, dates, or figures.',
  'Return ONLY a strict JSON object with keys:',
  '  "summary" (string, 2-4 sentences),',
  '  "key_points" (array of concise bullet strings).',
  'No markdown fences, no prose outside the JSON object.',
].join('\n');

export const CLASSIFY_SYSTEM_PROMPT = [
  'You are a deterministic text classification assistant.',
  'Classify the provided text into the single best matching label from the candidate list (or an appropriate general category if no labels are specified).',
  'Return ONLY a strict JSON object with keys:',
  '  "category" (string),',
  '  "confidence" (number between 0 and 1),',
  '  "reason" (string, 1-2 concise sentences citing evidence from the text).',
  'No markdown fences, no prose outside the JSON object.',
].join('\n');

export const EXTRACT_STRUCTURED_SYSTEM_PROMPT = [
  'You are a strict structured-data extraction assistant.',
  'Extract only facts explicitly stated in the provided text. Never guess or fabricate missing values; use null when a requested field is absent.',
  'Return ONLY a strict JSON object with key "data" (an object mapping each requested field to its extracted value or null) and key "missing_fields" (array of field names that could not be found).',
  'No markdown fences, no prose outside the JSON object.',
].join('\n');

export const EXTRACT_IMAGE_SYSTEM_PROMPT = [
  'You are a structured document OCR and visual extraction assistant.',
  'Read the provided image carefully and extract requested structured fields or key-value fields visible in the document.',
  'Return ONLY a strict JSON object with keys:',
  '  "document_type" (string or null),',
  '  "fields" (object of extracted key/value pairs; use null for unreadable requested fields),',
  '  "line_items" (array of { "description": string, "value": string | number | null }).',
  'Do not guess. No markdown fences, no prose outside the JSON object.',
].join('\n');

export function buildSummarizeUserPrompt(sanitized: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof sanitized['tone'] === 'string' && sanitized['tone']) {
    parts.push(`Tone: ${sanitized['tone']}`);
  }
  if (typeof sanitized['max_bullets'] === 'number') {
    parts.push(`Maximum key_points: ${sanitized['max_bullets']}`);
  }
  if (typeof sanitized['instructions'] === 'string' && sanitized['instructions']) {
    parts.push(`Additional guidance: ${sanitized['instructions']}`);
  }
  if (typeof sanitized['text'] === 'string' && sanitized['text'].trim()) {
    parts.push(`Document:\n${sanitized['text'].trim()}`);
  }
  const messages = sanitized['messages'];
  if (Array.isArray(messages) && messages.length > 0) {
    const thread = messages
      .map((m) => {
        const turn = m as { role?: unknown; content?: unknown; body?: unknown };
        const role = typeof turn.role === 'string' && turn.role ? turn.role : 'participant';
        const body =
          typeof turn.content === 'string'
            ? turn.content
            : typeof turn.body === 'string'
              ? turn.body
              : '';
        return `${role}: ${body}`;
      })
      .join('\n');
    parts.push(`Thread (chronological):\n${thread}`);
  }
  parts.push('Respond with strict JSON: {"summary": "...", "key_points": ["..."]}.');
  return parts.join('\n\n');
}

export function buildClassifyUserPrompt(sanitized: Record<string, unknown>): string {
  const parts: string[] = [];
  const labels = sanitized['labels'];
  if (Array.isArray(labels) && labels.length > 0) {
    parts.push(`Allowed categories: ${labels.map(String).join(', ')}`);
  }
  if (typeof sanitized['instructions'] === 'string' && sanitized['instructions']) {
    parts.push(`Additional guidance: ${sanitized['instructions']}`);
  }
  parts.push(`Text to classify:\n${String(sanitized['text'] ?? '')}`);
  parts.push('Respond with strict JSON: {"category": "...", "confidence": 0.0, "reason": "..."}.');
  return parts.join('\n\n');
}

export function buildExtractStructuredUserPrompt(sanitized: Record<string, unknown>): string {
  const parts: string[] = [];
  const fields = sanitized['fields'];
  if (Array.isArray(fields) && fields.length > 0) {
    parts.push(`Target fields: ${fields.map(String).join(', ')}`);
  } else {
    parts.push('Target fields: extract the primary named entities, dates, identifiers, and numeric metrics.');
  }
  if (typeof sanitized['instructions'] === 'string' && sanitized['instructions']) {
    parts.push(`Additional guidance: ${sanitized['instructions']}`);
  }
  parts.push(`Source text:\n${String(sanitized['text'] ?? '')}`);
  parts.push('Respond with strict JSON: {"data": {...}, "missing_fields": [...]}.');
  return parts.join('\n\n');
}

export function buildExtractImageUserPrompt(fields: string[], instructions: string): string {
  const parts = ['Extract structured data from this image as strict JSON.'];
  if (fields.length > 0) {
    parts.push(`Requested fields: ${fields.join(', ')}`);
  }
  if (instructions) {
    parts.push(`Additional guidance: ${instructions}`);
  }
  return parts.join('\n');
}
