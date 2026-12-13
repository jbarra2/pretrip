// Removes secrets (the TomTom key, the NWS contact) from text that came back
// from an outside API, in each spelling they can take in a URL or in JSON:
// raw, encodeURIComponent, query-string form (space as +), and JSON-escaped.
// Matching ignores case, since percent-encoding can change it.

import { clean } from './log.ts';

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*/g;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function spellings(secret: string): string[] {
  return [secret, encodeURIComponent(secret), new URLSearchParams({ s: secret }).toString().slice(2), JSON.stringify(secret).slice(1, -1)];
}

export function redactor(secrets: readonly (string | undefined)[]): (text: string) => string {
  const all = new Set<string>();
  for (const secret of secrets) {
    if (!secret) continue;
    for (const s of spellings(secret)) all.add(s);
    for (const m of secret.matchAll(EMAIL)) for (const s of spellings(m[0])) all.add(s);
  }
  // Longest first, so a secret that contains another is removed whole.
  const list = [...all].filter((s) => s.length >= 4).sort((a, b) => b.length - a.length);
  if (list.length === 0) return (text) => text;
  const pattern = new RegExp(list.map(escapeRegExp).join('|'), 'gi');
  return (text) => text.replace(pattern, '[redacted]');
}

// Text taken from an outside answer, made safe to show and to keep. Every
// secret is removed, even one split by control or invisible characters (a key
// broken by a tab or a zero-width space): then the joined-up text is what gets
// redacted and kept. Control and direction characters go, and spaces are
// squeezed. Markup stays as text: the page shows it with textContent.
export function safeText(redact: (text: string) => string): (text: string) => string {
  return (s) => {
    const joined = s.replace(/[\p{Cc}\p{Cf}]/gu, '');
    const source = redact(joined) !== joined ? joined : s.replace(/\p{Cf}/gu, '');
    return clean(redact(source)).replace(/\s+/g, ' ').trim();
  };
}
