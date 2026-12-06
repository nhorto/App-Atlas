/** @fileoverview Opens current source for the local viewer and for receipts, hiding credentials before showing any code. */
import { credentialTraceLines, maskTextNearCredential } from '../analyze/source-literals.js';
import { credentialLines, HIDDEN_SOURCE, sourceDisclosure } from '../model/source-disclosure.js';
import type { AtlasNode, SecretFinding } from '../model/types.js';
import { readProjectFile } from '../util/project-path.js';

/** Enough to explain one thing, capped so a single huge file cannot blow a budget. */
export const MAX_SOURCE_LINES = 220;
/** How much code the browser can show at once, after the secret check. */
export const MAX_SOURCE_CHARS = 7000;

/** The safe text and location for a clicked declaration or one line of evidence. */
export interface SourceSlice {
  path: string;
  startLine: number;
  endLine: number;
  code: string;
  /** True when the slice stops short of the declaration's real end. */
  truncated: boolean;
}

/**
 * Reads a file once for a viewer or a group of receipts, after checking the project's real
 * folder. When a key sent to the browser passes through the file (`findings`), the written
 * text on the lines it touches is hidden the same way its saved receipt was, so opening
 * the live file never shows a fallback value written beside the key.
 */
export function readSourceFile(root: string, file: string, findings?: readonly SecretFinding[]) {
  const read = readProjectFile(root, file);
  if (read === null) return null;
  const source = maskTextNearCredential(file, read, credentialTraceLines(findings, file));
  return { lines: source.split(/\r?\n/), hidden: credentialLines(read) };
}

/** Hides an entire clicked declaration if any part of it contains a flagged or recognizable secret. */
export function readSource(
  root: string,
  node: AtlasNode,
  maxLines = MAX_SOURCE_LINES,
  findings?: readonly SecretFinding[],
): SourceSlice | null {
  if (!node.path || !node.startLine) return null;
  const file = readSourceFile(root, node.path, findings);
  if (!file) return null;
  const start = node.startLine;
  const declaredEnd = node.endLine ?? start;
  const safe = sourceDisclosure(findings).code(node.path, start,
    file.lines.slice(start - 1, declaredEnd).join('\n'), declaredEnd,
    [...file.hidden].some((line) => line >= start && line <= declaredEnd));
  const end = Math.min(declaredEnd, start + maxLines);
  if (safe === HIDDEN_SOURCE) return { path: node.path, startLine: start, endLine: end, code: safe, truncated: false };
  const slice = file.lines.slice(start - 1, end).join('\n');
  const tooLong = slice.length > MAX_SOURCE_CHARS;
  return {
    path: node.path,
    startLine: start,
    endLine: end,
    code: tooLong ? `${slice.slice(0, MAX_SOURCE_CHARS)}\n…` : slice,
    truncated: tooLong || end < declaredEnd,
  };
}

/** Reads the cited line from within the project and hides it when the analyzer or live code identifies a secret. */
export function readReceiptSource(
  root: string, receiptPath: string, line: number, findings?: readonly SecretFinding[], secret = false,
): SourceSlice | null {
  if (secret) return { path: receiptPath, startLine: line, endLine: line, code: HIDDEN_SOURCE, truncated: false };
  const file = readSourceFile(root, receiptPath, findings);
  const code = file?.lines[line - 1];
  if (!file || code === undefined) return null;
  const safe = sourceDisclosure(findings).code(receiptPath, line, code, line, file.hidden.has(line));
  return {
    path: receiptPath, startLine: line, endLine: line,
    code: safe.slice(0, MAX_SOURCE_CHARS), truncated: safe.length > MAX_SOURCE_CHARS,
  };
}
