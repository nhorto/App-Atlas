/**
 * @fileoverview `app-atlas init` — teaching the user's own agent to document as it builds.
 *
 * This is the smallest file in the project and probably the highest-leverage one.
 *
 * The audience steers a coding agent all day. If that agent writes a `@fileoverview`
 * in every file it creates, App Atlas reads those verbatim: free, instant, accurate,
 * versioned with the code, and better than anything a summarising model would produce
 * from the outside, because the docstring was written by the thing that knew the
 * intent. Enrichment cost then trends toward zero on exactly the repos that get worked
 * on most, and the user's codebase ends up documented as a side effect of being mapped.
 *
 * The block is fenced with markers so running this twice updates in place instead of
 * stacking copies — people will run it again after every release.
 * With `--skill`, install the launch check instructions for Claude Code and Codex.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectPath } from './util/project-path.js';

const START = '<!-- app-atlas:conventions -->';
const END = '<!-- /app-atlas:conventions -->';

/** Instruction files agents actually read, in the order we would rather create one. */
const CANDIDATES = ['AGENTS.md', 'CLAUDE.md', '.cursorrules', '.github/copilot-instructions.md'];

const BLOCK = `${START}
## Documentation conventions

This repository is mapped with [App Atlas](https://github.com/nhorto/App-Atlas), which
reads docstrings straight out of the code and shows them to people who do not read code.
Write them as you go:

- **Every file** opens with a \`/** @fileoverview … */\` block saying what the file is
  for in one or two plain sentences — not what it contains, what it is *for*.
- **Every exported function and type** gets a docstring saying what it does, when it
  runs, and anything surprising about it.
- Write for someone who cannot read the code. "Checks a password against the database"
  beats "async wrapper around the users query". Avoid words the reader would only meet
  inside a codebase.
- If you change what something does, update its docstring in the same edit. App Atlas
  hashes bodies and docstrings separately and flags the ones that have drifted apart.

Docstrings are used verbatim and cost nothing. Anything left undocumented gets an
AI-generated description instead, so this is the cheapest documentation there is.
${END}`;

/** What happened to one agent instruction file, so init can show where it wrote. */
export interface InitResult {
  path: string;
  action: 'created' | 'updated' | 'unchanged';
}

/**
 * Adds the convention block to every agent instruction file in the project, creating
 * one if there are none. Returns what happened to each, so the CLI can report it.
 */
export function initConventions(root: string, only?: string): InitResult[] {
  const targets = only ? [only] : CANDIDATES.filter((name) => fs.existsSync(path.join(root, name)));

  // A repo with no agent instructions yet gets the file with the broadest support
  // rather than one vendor's — this convention is worth as much to Codex as to Claude.
  if (targets.length === 0) targets.push(CANDIDATES[0]);

  return targets.map((name) => write(path.join(root, name)));
}

/** What happened to one skill copy, including whether a different copy was kept. */
export interface SkillInstallResult {
  path: string;
  action: InitResult['action'] | 'kept';
}

/** Installs the bundled skill inside both project skill directories, keeping local edits unless forced. */
export function initSkill(root: string, force = false): SkillInstallResult[] {
  const bundled = fileURLToPath(new URL('../../skills/atlas/SKILL.md', import.meta.url));
  const skill = fs.readFileSync(bundled);
  const targets = ['.claude', '.agents'].map((agent) => {
    const file = path.resolve(root, agent, 'skills', 'atlas', 'SKILL.md');
    projectPath(root, file, true);
    return file;
  });
  return targets.map((filePath) => {
    const directory = projectPath(root, path.dirname(filePath), true);
    const target = path.join(directory, path.basename(filePath));
    fs.mkdirSync(directory, { recursive: true });
    try {
      fs.copyFileSync(bundled, target, fs.constants.COPYFILE_EXCL);
      return { path: filePath, action: 'created' };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }

    // A linked copy may belong to a different project. Replace the link on force
    // instead of writing to its destination.
    if (fs.lstatSync(target).isFile() && fs.readFileSync(target).equals(skill)) {
      return { path: filePath, action: 'unchanged' };
    }
    if (!force) return { path: filePath, action: 'kept' };

    const staging = fs.mkdtempSync(path.join(directory, '.install-'));
    try {
      const file = path.join(staging, 'SKILL.md');
      fs.copyFileSync(bundled, file);
      fs.renameSync(file, target);
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
    return { path: filePath, action: 'updated' };
  });
}

function write(filePath: string): InitResult {
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null;

  if (existing === null) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${BLOCK}\n`, 'utf8');
    return { path: filePath, action: 'created' };
  }

  const start = existing.indexOf(START);
  const end = existing.indexOf(END);

  if (start !== -1 && end > start) {
    const current = existing.slice(start, end + END.length);
    if (current === BLOCK) return { path: filePath, action: 'unchanged' };
    const updated = existing.slice(0, start) + BLOCK + existing.slice(end + END.length);
    fs.writeFileSync(filePath, updated, 'utf8');
    return { path: filePath, action: 'updated' };
  }

  // Appended rather than prepended: whatever the user put at the top of their own
  // instructions is more important than ours.
  const separator = existing.endsWith('\n') ? '\n' : '\n\n';
  fs.writeFileSync(filePath, `${existing}${separator}${BLOCK}\n`, 'utf8');
  return { path: filePath, action: 'updated' };
}
