/**
 * @fileoverview Keeps generated atlas files out of Git and checks whether an export
 * is tracked, so a shared map describes what everyone reading it can verify.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Creates a wildcard ignore file inside the cache, leaving existing rules alone.
 * Returns whether this call created the file. A custom cache ignore file can be used
 * to opt into tracking selected atlas files.
 */
export function ignoreAtlasDirectory(root: string): boolean {
  const dir = path.join(root, '.app-atlas');
  const file = path.join(dir, '.gitignore');
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(file) || isTrackedByGit(file)) return false;
    fs.writeFileSync(file, '*\n', { encoding: 'utf8', flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

/**
 * True when git is tracking this exact path — not merely that it sits inside a repo.
 *
 * Tracked is the question worth asking, rather than "is there a `.git` above this",
 * because almost every project this tool runs on is a git repo and only some of them
 * commit their map. The moment somebody commits it, it becomes a shared artifact and
 * this starts answering yes, which is exactly when the answer should change.
 *
 * Never throws. Any failure — git not installed, not a repository, a path outside the
 * work tree, a hung binary — is reported as untracked, which keeps the map's own
 * behaviour the same on a machine with no git as it is in a directory nobody shares.
 */
export function isTrackedByGit(filePath: string): boolean {
  try {
    const result = spawnSync('git', ['ls-files', '--error-unmatch', '--', path.basename(filePath)], {
      cwd: path.dirname(filePath),
      stdio: 'ignore',
      timeout: 5_000,
      // Git is a program name, and the arguments below are never a shell's business:
      // a repository path can contain a space, a quote or a semicolon.
      shell: false,
    });
    return result.status === 0;
  } catch {
    return false;
  }
}
