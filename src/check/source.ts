/**
 * @fileoverview The parts of `app-atlas check` that touch the disk and git: filling in the
 * code line a receipt points at, and checking out an earlier commit to compare with.
 *
 * A receipt is "path:line plus the code line", because a person deciding whether to trust
 * a finding wants to see the line, not go and find it. The analyzer keeps the line for
 * most findings; where it kept only the location, this reads it from the file — never for
 * a secret, whose line is the secret. A key sent to the browser at runtime is the one
 * secret whose receipt is shown: its lines read and return the key, they don't hold it,
 * and any text written beside the key on them was hidden when the receipt was saved.
 *
 * `--since <ref>` answers "what did my agent just change": the earlier commit is checked
 * out into a temporary git worktree outside the project, analyzed there, and removed. The
 * working tree the person is in is never touched.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isSentToBrowserItem, type Report } from '../model/report.js';
import { sourceDisclosure } from '../model/source-disclosure.js';
import type { SecretFinding } from '../model/types.js';
import { readSourceFile } from '../server/source.js';

/** Longest code line a receipt carries; past this it is cut with an ellipsis. */
const MAX_CODE = 160;

/**
 * Fills missing receipt code from the current file, leaving existing safe evidence
 * in place. Both forms are checked for credentials before any text is shortened.
 * Returns the same report for the terminal, JSON and MCP.
 */
export function fillReceiptCode(report: Report, root: string = report.root, findings?: readonly SecretFinding[]): Report {
  const files = new Map<string, ReturnType<typeof readSourceFile>>();
  const disclosure = sourceDisclosure(findings);
  for (const question of report.questions) {
    for (const item of question.items) {
      for (const receipt of item.receipt) {
        const { path: file, line } = receipt;
        if (!receipt.code && item.question !== 'secrets' && !files.has(file)) {
          files.set(file, readSourceFile(root, file, findings));
        }
        const source = files.get(file);
        const code = receipt.code ?? source?.lines[line - 1]?.trim() ?? '';
        const hideAll = item.question === 'secrets' && !isSentToBrowserItem(item);
        const safe = disclosure.code(file, line, code, line, hideAll || source?.hidden.has(line));
        if (safe) receipt.code = safe.length > MAX_CODE ? `${safe.slice(0, MAX_CODE - 1)}…` : safe;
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
  /** Removes the worktree and reports whether removal succeeded. Safe to call twice. */
  dispose: () => boolean;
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
 * slower honest comparison beats a fast wrong one. Interruptions cancel setup and
 * remove this worktree before the process exits.
 */
export async function checkoutSnapshot(
  dir: string, ref: string, onCleanupError: (message: string) => void = console.error,
): Promise<Snapshot> {
  const target = path.resolve(dir);
  let top: string;
  try {
    top = git(target, ['rev-parse', '--show-toplevel']);
  } catch {
    throw new Error(`--since needs a git repository, and ${target} is not in one`);
  }
  let commit: string;
  try {
    commit = git(target, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
  } catch {
    // The usual cause is a guessed branch name (`main` in a repo whose branch is
    // `master`), so name the ones that do exist and the always-safe choice.
    let branches: string[] = [];
    try {
      branches = git(target, ['for-each-ref', '--format=%(refname:short)', '--count=5', 'refs/heads']).split('\n').filter(Boolean);
    } catch {
      // No branches to suggest; the HEAD~1 hint still applies.
    }
    const known = branches.length ? ` Branches here: ${branches.join(', ')}.` : '';
    throw new Error(`--since ${ref}: git doesn't know that commit, branch or tag.${known} To compare with the commit before the last one, use --since HEAD~1.`);
  }
  // Git prints the long form of a path; on Windows the folder we were handed may be the
  // 8.3 short form (`C:\Users\RUNNER~1\…`, which os.tmpdir() returns on CI). Only the
  // native realpath expands short names, so both sides are spelled the same before
  // working out where the app sits inside the repo.
  const relative = path.relative(fs.realpathSync.native(top), fs.realpathSync.native(target));
  const holder = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'app-atlas-since-'));
  const tree = path.join(holder, 'tree');
  let removed: boolean | undefined;
  let adding: ChildProcess | undefined;
  let interrupted: number | undefined;
  const dispose = () => {
    if (removed !== undefined) return removed;
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', terminate);
    try {
      const worktrees = git(top, ['worktree', 'list', '--porcelain', '-z']).split('\0');
      if (worktrees.some((entry) => entry.startsWith('worktree ') && path.normalize(entry.slice(9)) === tree)) {
        git(top, ['worktree', 'remove', '--force', tree]);
      }
      fs.rmSync(holder, { recursive: true, force: true, maxRetries: 3 });
      removed = true;
    } catch {
      onCleanupError(`App Atlas couldn’t remove its temporary worktree at ${tree}.`);
      removed = false;
    }
    return removed;
  };
  const stop = (signal: 'SIGINT' | 'SIGTERM', exitCode: number) => {
    if (adding?.pid) {
      interrupted = exitCode;
      // Wait for Git to stop changing the worktree before removing it.
      try {
        if (process.platform === 'win32') adding.kill(signal);
        else process.kill(-adding.pid, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
      return;
    }
    dispose();
    process.exit(exitCode);
  };
  const interrupt = () => stop('SIGINT', 130);
  const terminate = () => stop('SIGTERM', 143);
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);

  try {
    const gitAdd = adding = spawn('git', ['worktree', 'add', '--detach', '--quiet', tree, commit], {
      cwd: top, stdio: 'ignore', detached: process.platform !== 'win32',
    });
    const status = await new Promise<number | null>((resolve, reject) => {
      gitAdd.once('error', reject);
      gitAdd.once('exit', resolve);
    });
    if (status !== 0) throw new Error('Git couldn’t create the temporary worktree for --since.');
    const inside = path.join(tree, relative);
    if (!fs.existsSync(inside)) throw new Error(`--since ${ref}: ${relative || 'this folder'} did not exist at that commit`);
    return { dir: inside, commit, dispose };
  } catch (error) {
    dispose();
    throw error;
  } finally {
    adding = undefined;
    if (interrupted !== undefined) {
      dispose();
      process.exit(interrupted);
    }
  }
}
