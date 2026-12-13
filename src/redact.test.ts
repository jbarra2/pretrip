import { describe, expect, test } from 'vitest';
import { redactor, safeText } from './redact.ts';

describe('redactor', () => {
  const KEY = 'Fake+Key/abc';
  const UA = 'pretrip (someone@example.invalid)';
  const redact = redactor([KEY, UA, undefined]);

  test('removes each spelling of the key', () => {
    for (const s of [KEY, encodeURIComponent(KEY), 'Fake%2BKey%2Fabc', JSON.stringify(KEY).slice(1, -1)]) {
      expect(redact(`before ${s} after`)).toBe('before [redacted] after');
    }
  });

  test('removes the JSON-escaped spelling of a key with a quote or backslash', () => {
    const key = 'ab"cd\\ef';
    const r = redactor([key]);
    const inJson = JSON.stringify({ url: `x?key=${key}` });
    expect(inJson).toContain('ab\\"cd\\\\ef');
    expect(r(inJson)).toBe('{"url":"x?key=[redacted]"}');
  });

  test('ignores case, since percent-encoding can change it', () => {
    expect(redact('key=fake%2bkey%2fabc')).toBe('key=[redacted]');
  });

  test('removes the User-Agent and the email inside it, in URL and form spellings', () => {
    expect(redact(`ua: ${UA}`)).toBe('ua: [redacted]');
    expect(redact('mail someone@example.invalid')).toBe('mail [redacted]');
    expect(redact(encodeURIComponent(UA))).toBe('[redacted]');
    expect(redact('pretrip+%28someone%40example.invalid%29')).toBe('[redacted]');
    expect(redact('someone%40example.invalid')).toBe('[redacted]');
  });

  test('leaves other text alone, and does nothing without secrets', () => {
    expect(redact('Olympia, WA')).toBe('Olympia, WA');
    expect(redactor([undefined, ''])('Fake+Key/abc')).toBe('Fake+Key/abc');
  });

  test('a secret that starts with another is removed whole', () => {
    expect(redactor(['abcd-1234', 'abcd-1234-extra'])('x abcd-1234-extra y')).toBe('x [redacted] y');
    expect(redactor(['abcd-1234-extra', 'abcd-1234'])('x abcd-1234-extra y')).toBe('x [redacted] y');
  });

  test('characters that mean something in a pattern are matched literally', () => {
    const r = redactor(['a.b*c']);
    expect(r('a.b*c')).toBe('[redacted]');
    expect(r('aXbbbc')).toBe('aXbbbc');
  });
});

describe('safeText', () => {
  const KEY = 'Fake+Key/abc';
  const text = safeText(redactor([KEY]));

  test('removes control and direction characters, and squeezes spaces', () => {
    expect(text('  Rain\n\tLikely\u202e  ')).toBe('Rain Likely');
    expect(text('a\u2028b\u2029c')).toBe('a b c');
    expect(text('Fog')).toBe('Fog');
    expect(text('Sn\u200bow')).toBe('Snow');
  });

  test('removes a secret even when control or invisible characters split it', () => {
    expect(text(`x ${KEY} y`)).toBe('x [redacted] y');
    expect(text('x Fake+K\tey/abc y')).toBe('x [redacted] y');
    expect(text('x Fake+K\u200bey/abc y')).toBe('x [redacted] y');
  });

  test('leaves markup as text: showing it safely is the page\'s job', () => {
    expect(text('<b>Snow</b>')).toBe('<b>Snow</b>');
  });
});
