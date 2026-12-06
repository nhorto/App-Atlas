/** @fileoverview Recognizes credential values in source so App Atlas can cite their locations without sharing the values. */

const TOKEN = /(?:eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{10,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{12,}|sk-[A-Za-z0-9_-]{16,}|(?:AKIA|ASIA)[A-Z0-9]{16}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{12,}|AIza[A-Za-z0-9_-]{30,}|sb_secret_[A-Za-z0-9_-]{12,})/g;
const NAMED = /(?:^|[^\w$])(?:["'`])?[\w$]*(?:api[_-]?key|token|credential|signing[_-]?key|private[_-]?key|client[_-]?secret|password|passwd|secret)(?:["'`])?\s*[:=]\s*(?:(["'`])((?:\\.|(?!\1)[^\r\n])+)\1|([A-Za-z0-9+/_=-]+)(?=\s|[;,}]|$))/gi;
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const AUTH = /(?:\bBearer\s+[A-Za-z0-9+/_=.-]{12,}|\b[a-z][a-z0-9+.-]*:\/\/[^\s"'\x60:@/]+:[^\s"'\x60@/]+@)/gi;

function placeholder(value: string): boolean {
  return /^(?:(?:(?:sk-|(?:sk|rk)_(?:live|test)_))?(?:your[-_ ]|example|placeholder|replace|dummy|x{8})|(?:password|changeme|undefined|null|true|false)$)/i.test(value);
}

/**
 * Values that sit next to a credential-sounding name but are not credentials: a route or
 * file path (`RESET_PASSWORD_PATH = '/api/password/reset'`), a URL with no user info, a
 * phrase, or a plain dashed word (`TOKEN_HEADER = 'x-session-token'`). Treating those as
 * secrets made the atlas redact route names, which also merged distinct doors into one.
 */
function notAValue(value: string): boolean {
  return /^[/.~]/.test(value) || /\s/.test(value) || /^[a-z][a-z0-9+.-]*:\/\/[^@\s]*$/i.test(value) || /^[a-z]+(?:[-_.:][a-z]+)*$/i.test(value);
}

/** Finds complete recognizable tokens in a string literal, including lowercase values with known prefixes. */
export function credentialValues(text: string): string[] {
  return [...text.matchAll(TOKEN)].map(([value]) => value).filter((value) => !placeholder(value));
}

/** Returns the offsets of recognizable tokens and values assigned to credential names in full source text. */
export function credentialSpans(text: string): { start: number; end: number; value: string }[] {
  const hits = [TOKEN, PRIVATE_KEY, AUTH].flatMap((pattern) => [...text.matchAll(pattern)]
    .filter(([value]) => !placeholder(value))
    .map(({ 0: value, index: start }) => ({ start, end: start + value.length, value })));
  for (const match of text.matchAll(NAMED)) {
    const value = match[2] ?? match[3];
    if (!value || placeholder(value) || value.includes('${') || notAValue(value)) continue;
    const start = match.index + match[0].lastIndexOf(value);
    // Only treat a bare value as a credential in an environment-file assignment.
    if (!match[2]) {
      const prefix = text.slice(text.lastIndexOf('\n', start - 1) + 1, start);
      if (!/^\s*(?:export\s+)?\w+\s*=\s*$/.test(prefix)) continue;
    }
    hits.push({ start, end: start + value.length, value });
  }
  return hits;
}

/** Masks detected credentials in saved text before it becomes a receipt or part of a fix prompt. */
export function redactCredentialValues(text: string): string {
  const spans = credentialSpans(text);
  for (const { 0: value, index: start } of text.matchAll(/(?<![\w/.])[a-z0-9]{32,}(?![\w/.])/g)) {
    spans.push({ start, end: start + value.length, value });
  }
  let end = 0;
  let safe = '';
  for (const span of spans.sort((a, b) => a.start - b.start)) {
    if (span.start >= end) safe += text.slice(end, span.start) + '•••';
    end = Math.max(end, span.end);
  }
  return safe + text.slice(end);
}
