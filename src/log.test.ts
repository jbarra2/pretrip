import { describe, expect, test } from 'vitest';
import { consoleLog } from './log.ts';

describe('consoleLog', () => {
  test('prefixes each line and replaces control, line-break and direction characters', () => {
    const lines: string[] = [];
    const log = consoleLog((l) => lines.push(l));
    const esc = String.fromCharCode(27);
    const rlo = String.fromCodePoint(0x202e);
    const lineSep = String.fromCodePoint(0x2028);
    const paraSep = String.fromCodePoint(0x2029);
    log(`Saved place "A${esc}[2J${rlo}B\nC\rD${lineSep}E${paraSep}F"`);
    expect(lines).toEqual(['[pretrip] Saved place "A [2J B C D E F"']);
    expect(lines[0]).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  });
});
