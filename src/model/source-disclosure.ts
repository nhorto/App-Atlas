/** @fileoverview Applies the same rules to live source and saved evidence before showing code to a person or agent. */
import { credentialSpans } from './credentials.js';
import { redactSecrets } from './report.js';
import type { Atlas, SecretFinding } from './types.js';

/** The message shown in place of a source line or declaration containing a credential. */
export const HIDDEN_SOURCE = '(line hidden: it contains a secret)';

function pathKey(file: string): string {
  return file.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Indexes the lines already flagged by the analyzer, including references without a literal.
 * A credential sent to the browser at runtime is left out: its lines are the code that
 * reads and returns the value (`return c.json({ apiKey })`), never the value itself, and
 * hiding them would blank the very door line a reader needs to open. Any text written on
 * those lines (a fallback beside the key) is hidden on its own, before this runs: see
 * `analyze/source-literals.ts`.
 */
export function sourceDisclosure(findings: readonly (Pick<SecretFinding, 'path' | 'line'> & { kind?: SecretFinding['kind'] })[] = []) {
  const byFile = new Map<string, Set<number>>();
  for (const finding of findings) {
    if (finding.kind === 'sent-to-browser') continue;
    const file = pathKey(finding.path);
    if (!byFile.has(file)) byFile.set(file, new Set());
    byFile.get(file)!.add(finding.line);
  }

  return {
    /** Checks whole evidence before the caller shortens it for display. */
    code(file: string, start: number, code: string, end = start, forceHide = false): string {
      return forceHide || [...(byFile.get(pathKey(file)) ?? [])].some((line) => line >= start && line <= end) ||
        redactSecrets(code) !== code || code.includes('[redacted credential]')
        ? HIDDEN_SOURCE : code;
    },
  };
}

/** Finds lines occupied by a credential that spans several lines, such as a private key block. */
export function credentialLines(source: string, spans = credentialSpans(source)): Set<number> {
  const boundaries = [...source.matchAll(/\n/g)].map(({ index }) => index);
  const hidden = new Set<number>();
  let first = 0;
  for (const { start, end } of spans.toSorted((a, b) => a.start - b.start)) {
    while (boundaries[first] < start) first++;
    let line = first;
    hidden.add(line + 1);
    while (boundaries[line] < end - 1) hidden.add(++line + 1);
  }
  return hidden;
}

/**
 * Protects captured evidence before it can be used to build a report, a fix prompt
 * or a map. Returns the original atlas when there is nothing to hide.
 */
export function protectAtlasSource(atlas: Atlas, extra: readonly Pick<SecretFinding, 'path' | 'line'>[] = []): Atlas {
  const disclosure = sourceDisclosure([...(atlas.meta.secretFindings ?? []), ...extra]);
  function protect(value: unknown): unknown {
    if (!value || typeof value !== 'object') return value;
    if (Array.isArray(value)) {
      const updated = value.map(protect);
      return updated.some((element, index) => element !== value[index]) ? updated : value;
    }
    const fields = value as Record<string, unknown>;
    let safe = fields;
    if (typeof fields.snippet === 'string') {
      const file = typeof fields.path === 'string' ? fields.path : '';
      const line = typeof fields.line === 'number' ? fields.line : 0;
      const code = disclosure.code(file, line, fields.snippet, line + fields.snippet.split('\n').length - 1);
      if (code !== fields.snippet) safe = { ...safe, snippet: code };
    }
    for (const [key, entry] of Object.entries(fields)) {
      if (key === 'snippet') continue;
      const updated = protect(entry);
      if (updated !== entry) {
        if (safe === fields) safe = { ...fields };
        safe[key] = updated;
      }
    }
    return safe;
  }
  return protect(atlas) as Atlas;
}
