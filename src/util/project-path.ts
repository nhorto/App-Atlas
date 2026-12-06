/** @fileoverview Keeps project file reads and writes inside the folder the user chose, even when paths use links. */
import fs from 'node:fs';
import path from 'node:path';

function contains(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * Resolves a project path after checking each existing component, so a link cannot
 * route a read or write outside the project. For a new file, checks its existing parents.
 */
export function projectPath(root: string, target: string, allowMissing = false): string {
  const absoluteRoot = path.resolve(root);
  const absoluteTarget = path.resolve(absoluteRoot, target);
  const realRoot = fs.realpathSync(absoluteRoot);
  if (!contains(absoluteRoot, absoluteTarget)) throw new Error('That path is outside the project.');
  let current = realRoot;
  for (const component of path.relative(absoluteRoot, absoluteTarget).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    let exists = true;
    if (allowMissing) {
      try {
        fs.lstatSync(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        exists = false;
      }
    }
    if (exists) current = fs.realpathSync(current);
    if (!contains(realRoot, current)) throw new Error('That path is outside the project.');
  }
  return current;
}

/**
 * Reads a regular source file for a code viewer. Opens the checked path without
 * following a replacement link at the final component on platforms that support it.
 */
export function readProjectFile(root: string, file: string): string | null {
  try {
    const checked = projectPath(root, file);
    const handle = fs.openSync(checked, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      if (!fs.fstatSync(handle).isFile()) return null;
      return fs.readFileSync(handle, 'utf8');
    } finally {
      fs.closeSync(handle);
    }
  } catch {
    return null;
  }
}
