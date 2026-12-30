import { describe, expect, it } from 'vitest';
import { stripPii } from '../src/pii.ts';

describe('stripPii', () => {
  it('enforces top-level allow-list and strips nested PII keys', () => {
    const { sanitized, report } = stripPii({
      messages: [
        { role: 'user', content: 'Hello there', sender_name: 'Jordan', billing_address: '123 Main St' },
      ],
      email: 'jordan@example.com',
      unknown_extra: 'should-drop',
      tone: 'concise',
    });

    expect(Object.keys(sanitized).sort()).toEqual(['messages', 'tone']);
    const firstMsg = (sanitized['messages'] as Array<Record<string, unknown>>)[0]!;
    expect(firstMsg['sender_name']).toBeUndefined();
    expect(firstMsg['billing_address']).toBeUndefined();
    expect(firstMsg['content']).toBe('Hello there');
    expect(report.stripped_fields).toEqual(
      expect.arrayContaining(['email', 'unknown_extra', 'messages[0].sender_name', 'messages[0].billing_address']),
    );
    expect(report.total_in).toBeGreaterThan(report.total_out);
  });

  it('redacts inline emails, phone numbers, and SSNs inside allowed strings', () => {
    const { sanitized, report } = stripPii({
      text: 'Contact me at jane.doe@example.org or 555-867-5309. SSN: 123-45-6789.',
    });

    expect(sanitized['text']).toBe(
      'Contact me at [REDACTED_EMAIL] or [REDACTED_PHONE]. SSN: [REDACTED_SSN].',
    );
    expect(report.redacted_patterns).toEqual(['text:email', 'text:ssn', 'text:phone']);
  });

  it('supports custom allow-lists', () => {
    const { sanitized, report } = stripPii(
      { topic: 'cloud', email: 'a@b.com', text: 'drop me' },
      new Set(['topic']),
    );
    expect(sanitized).toEqual({ topic: 'cloud' });
    expect(report.stripped_fields).toEqual(['email', 'text']);
  });
});
