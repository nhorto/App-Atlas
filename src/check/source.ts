/**
 * @fileoverview The parts of `app-atlas check` that touch the disk and git: filling in the
 * code line a receipt points at, and checking out an earlier commit to compare with.
 *
 * A receipt is "path:line plus the code line", because a person deciding whether to trust
 * a finding wants to see the line, not go and find it. The analyzer keeps the line for
 * most findings; where it kept only the location, this reads it from the file — never for
 * a secret, whose line is the secret.
 *
 * `--since <ref>` answers "what did my agent just change": the earlier commit is checked
 * out into a temporary git worktree outside the project, analyzed there, and removed. The
 * working tree the person is in is never touched.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets, type Report } from '../model/report.js';

/** Longest code line a receipt carries; past this it is cut with an ellipsis. */
const MAX_CODE = 160;

/**
 * Fills in the code line of every receipt that has only a location, reading the file
 * under the report's root. Items about secrets are left alone: the line that holds a key
 * would print the key. Everything read is passed through `redactSecrets` anyway.
 * Returns the same report, changed in place, so the JSON, the terminal and MCP all carry
 * the same receipts.
 */
export function fillReceiptCode(report: Report, root: string = report.root): Report {
  const files = new Map<string, string[] | null>();
  const lineOf = (file: string, line: number): string | null => {
    if (!files.has(file)) {
      try {
        const full = path.resolve(root, file);
        // Only files inside the analyzed folder: a receipt is never a way to read elsewhere.
        const rel = path.relative(path.resolve(root), full);
        files.set(file, rel.startsWith('..') || path.isAbsolute(rel) ? null : fs.readFileSync(full, 'utf8').split(/\r?\n/));
      } catch {
        files.set(file, null);
      }
    }
    const text = files.get(file)?.[line - 1]?.trim();
    return text ? text : null;
  };
  for (const question of report.questions) {
    for (const item of question.items) {
      if (item.question === 'secrets') continue;
      for (const receipt of item.receipt) {
        if (receipt.code) continue;
        const code = lineOf(receipt.path, receipt.line);
        if (code) receipt.code = redactSecrets(code.length > MAX_CODE ? `${code.slice(0, MAX_CODE - 1)}…` : code);
      }
    }
  }
  return report;
}

/** An earlier commit, checked out on its own for comparison. */
export interface Snapshot {
  /** The folder to analyze: the same app inside the checked-out commit. */
  dir: string;
  /** The full commit the ref named. */
  commit: string;
  /** Removes the worktree. Safe to call twice. */
  dispose: () => void;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/**
 * Checks out `ref` into a temporary worktree outside the project and returns the folder
 * that corresponds to `dir` inside it. Throws, in plain words, when `dir` is not in a git
 * repository or the ref names nothing.
 *
 * The snapshot is analyzed from scratch. Copying the project's cache (`.app-atlas/`) across
 * was tried and changed a verdict: cached entries carry the folder they were read from, and
 * a door whose effect sits in an unchanged file came out "couldn't tell" in the copy. A
 * slower honest comparison beats a fast wrong one.
 */
export function checkoutSnapshot(dir: string, ref: string): Snapshot {
  const target = path.resolve(dir);
  let top: string;
  try {
    top = git(target, ['rev-parse', '--show-toplevel']);
  } catch {
    throw new Error(`--since needs a git repository, and ${target} is not in one`);
  }
  let commit: string;
  try {
    commit = git(target, ['rev-parse', '--verify', `${ref}^{commit}`]);
  } catch {
    throw new Error(`--since ${ref}: git doesn't know that commit, branch or tag`);
  }
  const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'app-atlas-since-'));
  const tree = path.join(holder, 'tree');
  git(top, ['worktree', 'add', '--detach', '--quiet', tree, commit]);
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    try {
      git(top, ['worktree', 'remove', '--force', tree]);
    } catch {
      /* removed below either way */
    }
    fs.rmSync(holder, { recursive: true, force: true, maxRetries: 3 });
    try {
      git(top, ['worktree', 'prune']);
    } catch {
      /* nothing to prune */
    }
  };
  const inside = path.join(tree, path.relative(fs.realpathSync(top), fs.realpathSync(target)));
  if (!fs.existsSync(inside)) {
    dispose();
    throw new Error(`--since ${ref}: ${path.relative(fs.realpathSync(top), fs.realpathSync(target)) || 'this folder'} did not exist at that commit`);
  }
  return { dir: inside, commit, dispose };
}
