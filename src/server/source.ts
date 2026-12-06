/**
 * @fileoverview Reading a declaration out of the file it lives in.
 *
 * Shared by the explain endpoint (which sends it to a model) and the walkthrough
 * drawer (which shows it to a person). Reading on demand rather than keeping every
 * function body in the atlas keeps the export small, and means what you see is
 * whatever is on disk right now rather than whatever was there at analysis time.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AtlasNode } from '../model/types.js';

/** Enough to explain one thing, capped so a single huge file cannot blow a budget. */
export const MAX_SOURCE_LINES = 220;
export const MAX_SOURCE_CHARS = 7000;

export interface SourceSlice {
  path: string;
  startLine: number;
  endLine: number;
  code: string;
  /** True when the slice stops short of the declaration's real end. */
  truncated: boolean;
}

export function readSource(root: string, node: AtlasNode, maxLines = MAX_SOURCE_LINES): SourceSlice | null {
  if (!node.path || !node.startLine) return null;
  const absolute = path.resolve(root, node.path);
  // Never read outside the analyzed project, whatever a node id claims.
  if (!absolute.startsWith(path.resolve(root))) return null;

  try {
    const lines = fs.readFileSync(absolute, 'utf8').split(/\r?\n/);
    const declaredEnd = node.endLine ?? node.startLine;
    const end = Math.min(declaredEnd, node.startLine + maxLines);
    const slice = lines.slice(node.startLine - 1, end).join('\n');
    const tooLong = slice.length > MAX_SOURCE_CHARS;
    return {
      path: node.path,
      startLine: node.startLine,
      endLine: end,
      code: tooLong ? `${slice.slice(0, MAX_SOURCE_CHARS)}\n…` : slice,
      truncated: tooLong || end < declaredEnd,
    };
  } catch {
    return null;
  }
}


/**
 * Opens the exact line cited by a Report receipt. Checks the real file location so a
 * link inside the project cannot point outside it, and leaves other lines unopened.
 */
export function readReceiptSource(root: string, receiptPath: string, line: number): SourceSlice | null {
  try {
    const file = fs.realpathSync(path.resolve(root, receiptPath));
    const relative = path.relative(fs.realpathSync(root), file);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;

    const code = fs.readFileSync(file, 'utf8').split(/\r?\n/)[line - 1];
    if (code === undefined) return null;
    return { path: receiptPath, startLine: line, endLine: line, code: code.slice(0, MAX_SOURCE_CHARS), truncated: code.length > MAX_SOURCE_CHARS };
  } catch {
    return null;
  }
}
