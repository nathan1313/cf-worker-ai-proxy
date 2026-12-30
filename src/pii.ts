// Fail-closed allow-list + recursive key-based PII stripping + inline pattern redaction.

export const DEFAULT_PII_ALLOW_LIST = new Set([
  'text',
  'messages',
  'labels',
  'fields',
  'max_bullets',
  'tone',
  'instructions',
  'context',
]);

const PII_KEY_RE =
  /(^|_|\b)(name|email|phone|mobile|address|street|zip|postal|ssn|dob|birth|username|handle|ip_address|card_number|account_number)(_|$|\b)/i;

const INLINE_EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const INLINE_SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
const INLINE_PHONE_RE = /(?<!\w)(?:\+?1[-.\s]?)?(?:\(\d{3}\)|\d{3})[-.\s]\d{3}[-.\s]\d{4}\b/g;

export interface PiiReport {
  stripped_fields: string[];
  allowed_fields: string[];
  redacted_patterns: string[];
  total_in: number;
  total_out: number;
}

export function stripPii(
  body: unknown,
  allowList: ReadonlySet<string> = DEFAULT_PII_ALLOW_LIST,
): { sanitized: Record<string, unknown>; report: PiiReport } {
  const report: PiiReport = {
    stripped_fields: [],
    allowed_fields: [],
    redacted_patterns: [],
    total_in: 0,
    total_out: 0,
  };
  const input = (body && typeof body === 'object' && !Array.isArray(body)
    ? body
    : {}) as Record<string, unknown>;

  report.total_in = countLeaves(input);
  const sanitized: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(input)) {
    if (PII_KEY_RE.test(key)) {
      report.stripped_fields.push(key);
      continue;
    }
    if (allowList.has(key)) {
      sanitized[key] = scrubNested(value, report, key);
      report.allowed_fields.push(key);
      continue;
    }
    report.stripped_fields.push(key);
  }

  report.total_out = countLeaves(sanitized);
  return { sanitized, report };
}

function scrubNested(value: unknown, report: PiiReport, path: string): unknown {
  if (typeof value === 'string') {
    return scrubString(value, report, path);
  }
  if (Array.isArray(value)) {
    return value.map((v, i) => scrubNested(v, report, `${path}[${i}]`));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (PII_KEY_RE.test(k)) {
        report.stripped_fields.push(`${path}.${k}`);
        continue;
      }
      out[k] = scrubNested(v, report, `${path}.${k}`);
    }
    return out;
  }
  return value;
}

function scrubString(input: string, report: PiiReport, path: string): string {
  let out = input;
  out = replaceWithAudit(out, INLINE_EMAIL_RE, '[REDACTED_EMAIL]', `${path}:email`, report);
  out = replaceWithAudit(out, INLINE_SSN_RE, '[REDACTED_SSN]', `${path}:ssn`, report);
  out = replaceWithAudit(out, INLINE_PHONE_RE, '[REDACTED_PHONE]', `${path}:phone`, report);
  return out;
}

function replaceWithAudit(
  input: string,
  pattern: RegExp,
  replacement: string,
  label: string,
  report: PiiReport,
): string {
  let matched = false;
  const result = input.replace(pattern, () => {
    matched = true;
    return replacement;
  });
  if (matched) report.redacted_patterns.push(label);
  return result;
}

function countLeaves(obj: unknown): number {
  if (obj === null || obj === undefined) return 0;
  if (Array.isArray(obj)) return obj.reduce((n: number, v) => n + countLeaves(v), 0);
  if (typeof obj !== 'object') return 1;
  return Object.values(obj as Record<string, unknown>).reduce((n: number, v) => n + countLeaves(v), 0);
}
