// The server's only logger. Callers pass a fixed message plus, at most, a
// place's saved name ("Home"). Never an address, coordinates, a URL, a key or
// an error's own message. Control and direction characters are replaced, so a
// saved name can't fake a line or rewrite the terminal.

export type Log = (message: string) => void;

export function clean(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');
}

export function consoleLog(write: (line: string) => void = console.log): Log {
  return (message) => write(`[pretrip] ${clean(message)}`);
}
