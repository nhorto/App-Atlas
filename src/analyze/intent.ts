/**
 * @fileoverview The project's own word about its doors: `atlas.json`, read from the app
 * being analyzed (or the repo root above it) and checked against the code on every run.
 *
 * ```json
 * {
 *   "guards": ["requireAgent", "requireOrch", "requirePerson"],
 *   "public": ["/api/auth/*", "/api/e/:token"],
 *   "intended": { "GET /api/me": "Returns null when signed out; that is fine." },
 *   "tables": { "menu": { "read": "anyone", "reason": "The menu is public." } },
 *   "secrets": { "GET /rotate#PARTNER_SECRET": "The partner's widget signs its own requests." }
 * }
 * ```
 *
 * The file teaches App Atlas names and intentions; it never overrides what the code
 * shows. A guard listed here makes a door checked only when the handler really calls it
 * first — and never when it is a session read or a function App Atlas read and saw let
 * callers through. A table listed under "tables" is shared on purpose for *reading*;
 * the audience can be narrower than the approval, and writing is never approved this way.
 * An entry under "secrets" names a door and one credential it sends to the browser on
 * purpose; the report shows the reason, the same door sending a different credential is
 * still raised, and the door's own checks are untouched. A name or a path that matches nothing is
 * reported in plain words, so a stale entry is noticed instead of silently trusted.
 * Typically an agent proposes the entries and the owner approves them.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IntentFile } from '../model/access.js';
import { patternMatches, rejectedGuard, secretEntryWords, splitSecretEntry, tableEntryMatches } from '../model/access.js';
import { TABLE_READ_LABEL, tableReadAudience, type TableApproval, type TableReadAudience } from '../model/tables.js';
import type { AtlasNode, EndpointMeta, TypeMeta } from '../model/types.js';
import { toPosix } from '../util/paths.js';
import { projectPath, readProjectFile } from '../util/project-path.js';

/**
 * The name of the project's own file about its doors. Looked for in the analyzed app's
 * folder, then at the repo root. Not to be confused with `.app-atlas/atlas.json`, the
 * export App Atlas writes for itself.
 */
export const INTENT_FILE = 'atlas.json';

/** The keys App Atlas reads in `atlas.json`. A file with none of them is somebody else's. */
const KNOWN_KEYS = ['guards', 'public', 'intended', 'tables', 'secrets'] as const;

const TABLE_MAP = 'a table to the reason its rows are shared, with "read" set to "anyone" or "signed-in" for new entries';
const REASON_MAPS = {
  intended: 'a door to the reason it is open',
  secrets: 'a door and the key it sends ("GET /rotate#PARTNER_SECRET") to the reason it sends it to the browser',
};
const ALLOWED_KEYS = new Set<string>([...KNOWN_KEYS, '$schema']);

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function reasonMap(value: unknown): value is Record<string, string> {
  return object(value) && Object.values(value).every((reason) => typeof reason === 'string');
}

function tableMap(value: unknown): value is Record<string, TableApproval> {
  return object(value) && Object.values(value).every((entry) => typeof entry === 'string' || (
    object(entry) && (entry.read === 'anyone' || entry.read === 'signed-in') && typeof entry.reason === 'string'
  ));
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

/**
 * The result of looking for `atlas.json`: the usable part of the file, or nothing, and
 * the problems with it in plain words. A broken file never stops an analysis; it shows
 * up as a warning, and whatever could be read is still used.
 */
export interface LoadedIntent {
  /** The file's usable contents, or null when there is no file or none of it was usable. */
  intent: IntentFile | null;
  /** The selected file's project-relative path, even when its contents could not be read. */
  file?: string;
  /** Problems reading it, in plain words. Shown with the analyzer's other warnings. */
  warnings: string[];
}

/**
 * Reads `atlas.json` from the analyzed app's folder, falling back to the repo root.
 * Never throws: a missing file is no intent file, and a broken one is a warning.
 *
 * Runs once at the start of every analysis, so an edit to the file takes effect on the
 * next run. The repo root is a fallback so one file can serve a monorepo's apps.
 */
export function loadIntent(scopeRoot: string, repoRoot?: string | null): LoadedIntent {
  const candidates = [scopeRoot, ...(repoRoot && path.resolve(repoRoot) !== path.resolve(scopeRoot) ? [repoRoot] : [])];
  for (const dir of candidates) {
    const file = path.join(dir, INTENT_FILE);
    const shown = toPosix(path.relative(repoRoot ?? scopeRoot, file)) || INTENT_FILE;
    let raw: unknown;
    try {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) continue;
      const root = repoRoot ?? scopeRoot;
      const content = stat.isFile() ? readProjectFile(root, path.resolve(file)) : null;
      if (content === null) return { intent: null, file: shown, warnings: [`${shown} could not be opened inside the project, so it was ignored`] };
      raw = JSON.parse(content);
    } catch {
      return { intent: null, file: shown, warnings: [`${shown} could not be read as JSON, so it was ignored`] };
    }
    return { ...parseIntent(raw, shown), file: shown };
  }
  return { intent: null, warnings: [] };
}

/**
 * Checks the shape of a parsed `atlas.json`, keeping what is usable and saying what is
 * not — a list that is not a list of names is dropped with a warning, and an unknown
 * key is pointed out, so a typo does not silently do nothing.
 *
 * A file with none of App Atlas's keys is taken to be somebody else's `atlas.json` (a
 * MongoDB Atlas config, say) and is ignored without complaint.
 */
export function parseIntent(raw: unknown, shown: string): LoadedIntent {
  const warnings: string[] = [];
  if (!object(raw)) {
    return { intent: null, warnings: [`${shown} is not a JSON object, so it was ignored`] };
  }
  const obj = raw;
  // Somebody else's `atlas.json` (a MongoDB Atlas config, say) is not ours to complain about.
  if (!KNOWN_KEYS.some((key) => key in obj)) return { intent: null, warnings: [] };
  const strings = (key: string): string[] => {
    const value = obj[key];
    if (value === undefined) return [];
    if (!stringList(value)) {
      warnings.push(`${shown}: "${key}" should be a list of strings, so it was ignored`);
      return [];
    }
    return value;
  };
  const guards = strings('guards');
  const publicPaths = strings('public');
  const intended = reasonMap(obj.intended) ? obj.intended : {};
  const tables = tableMap(obj.tables) ? obj.tables : {};
  if (obj.intended !== undefined && intended !== obj.intended) {
    warnings.push(`${shown}: "intended" should map a door to the reason it is open, so it was ignored`);
  }
  if (obj.tables !== undefined && tables !== obj.tables) {
    warnings.push(`${shown}: "tables" should map ${TABLE_MAP}, so it was ignored`);
  }
  const secrets = reasonMap(obj.secrets) ? obj.secrets : {};
  if (obj.secrets !== undefined && secrets !== obj.secrets) {
    warnings.push(`${shown}: "secrets" should map ${REASON_MAPS.secrets}, so it was ignored`);
  }
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_KEYS.has(key)) {
      warnings.push(`${shown}: "${key}" is not something App Atlas reads (it knows guards, public, intended, tables and secrets)`);
    }
  }
  return { intent: { path: shown, guards, public: publicPaths, intended, tables, ...(Object.keys(secrets).length ? { secrets } : {}) }, warnings };
}

/**
 * The entries that match nothing in this run, or nothing they may approve — "atlas.json
 * says requireFoo is a check, but no handler calls it", "atlas.json says /api/old is
 * public, but no door is at that address", "atlas.json says the menu table is shared on
 * purpose, but there is no such table". Also the entries App Atlas sets aside: a guard
 * that only reads who is signed in ("atlas.json says getSession is a check, but it only
 * reads who is signed in — it was not used"), a guard it read and saw turn nobody away,
 * and a `public` or `intended` entry whose only matches are doors in tests. Worked out
 * after the doors are known, every run, so an entry that went stale when the code moved
 * — or never meant what it seemed to — is said out loud rather than trusted. An old
 * table reason still works and gets a suggestion to name the current read audience.
 */
export function verifyIntent(intent: IntentFile, nodes: AtlasNode[]): string[] {
  const endpoints = nodes.filter((node) => node.kind === 'endpoint' && (node.meta as unknown as EndpointMeta).route !== null);
  const doors = endpoints.map((node) => node.meta as unknown as EndpointMeta);
  // Doors only the test suite declares, or that live in test code: nobody outside a test
  // run can knock on them, so an entry that matches only those approves nothing real.
  const testOnly = new Set(endpoints.filter((node) => node.zone === 'test' || (node.meta as unknown as EndpointMeta).declaredInTest)
    .map((node) => node.meta as unknown as EndpointMeta));
  const real = doors.filter((meta) => !testOnly.has(meta));
  const calls = new Set(doors.flatMap((meta) => meta.firstCalls ?? []));
  const called = (name: string) => [...calls].some((call) => call === name || call.endsWith(`.${name}`));
  const warnings: string[] = [];
  for (const name of intent.guards) {
    if (!called(name)) {
      warnings.push(`${intent.path} says ${name} is a check, but no handler calls it first — it was not used`);
      continue;
    }
    // A session read, or a function App Atlas read and saw let every caller through, is
    // never counted (`rejectedGuard`); say so rather than leave the owner believing it.
    if (rejectedGuard(name) === 'session-read') {
      warnings.push(`${intent.path} says ${name} is a check, but it only reads who is signed in — it was not used`);
      continue;
    }
    const callers = doors.filter((meta) => (meta.firstCalls ?? []).some((call) => call === name || call.endsWith(`.${name}`)));
    if (callers.every((meta) => rejectedGuard(name, meta) === 'not-refusing')) {
      warnings.push(`${intent.path} says ${name} is a check, but App Atlas read it and found no place where it turns a caller away — it was not used`);
    }
  }
  for (const pattern of intent.public) {
    if (!doors.some((meta) => patternMatches(pattern, meta))) {
      warnings.push(`${intent.path} says ${pattern} is public, but no door matches it`);
    } else if (!real.some((meta) => patternMatches(pattern, meta))) {
      warnings.push(`${intent.path} says ${pattern} is public, but it only matches doors in tests — it was not used`);
    }
  }
  for (const pattern of Object.keys(intent.intended)) {
    if (!doors.some((meta) => patternMatches(pattern, meta))) {
      warnings.push(`${intent.path} explains ${pattern}, but no door matches it`);
    } else if (!real.some((meta) => patternMatches(pattern, meta))) {
      warnings.push(`${intent.path} explains ${pattern}, but it only matches doors in tests — it was not used`);
    }
  }
  const tables = tableReadTargets(nodes);
  for (const [entry, approval] of Object.entries(intent.tables ?? {})) {
    const matches = tables.filter(({ name }) => typeof approval === 'string' ? tableEntryMatches(entry, name) : boundTableMatches(entry, name));
    if (!matches.length) {
      warnings.push(`${intent.path} says the ${entry} table is shared on purpose, but App Atlas found no table by that name`);
    } else if (typeof approval === 'string') {
      for (const { name, read } of matches) {
        const suggestion = read
          ? `The rules currently show ${TABLE_READ_LABEL[read].toLowerCase()} can read it. Switch to { "read": "${read}", "reason": "…" } to name who may read it.`
          : `App Atlas couldn't tell who can read all its rows. You can name the approved audience with { "read": "anyone" or "signed-in", "reason": "…" }.`;
        warnings.push(`${intent.path} has an older read approval for ${name}. It still works. ${suggestion}`);
      }
    }
  }
  return warnings;
}

function tableReadTargets(nodes: readonly AtlasNode[]): { name: string; read?: TableReadAudience }[] {
  const targets = new Map<string, TableReadAudience | undefined>();
  for (const node of nodes) {
    if (node.kind !== 'type' || node.meta.typeKind !== 'table') continue;
    const meta = node.meta as unknown as TypeMeta;
    targets.set(node.name, tableReadAudience(meta.tableRules?.select));
    for (const view of meta.exposedByViews ?? []) {
      if (!targets.has(view.view) || !view.unsure) {
        targets.set(view.view, view.unsure ? undefined : view.audience === 'anon' ? 'anyone' : 'signed-in');
      }
    }
  }
  return [...targets].map(([name, read]) => ({ name, read }));
}

function boundTableMatches(entry: string, name: string): boolean {
  return tableEntryMatches(entry, name) || !name.includes('.') && tableEntryMatches(entry, `public.${name}`);
}

/** Finds the table or view and its current read audience before recording a new approval. */
export function resolveTableRead(nodes: readonly AtlasNode[], entry: string): { name: string; read?: TableReadAudience } | undefined {
  const matches = tableReadTargets(nodes).filter(({ name }) => boundTableMatches(entry, name));
  const exact = matches.find(({ name }) => name.toLowerCase() === entry.trim().toLowerCase());
  if (matches.length > 1 && !exact) {
    throw new Error(`More than one table matches ${entry}. Give its full name.`);
  }
  const match = exact ?? matches[0];
  return match && !match.name.includes('.') && (matches.length > 1 || entry.includes('.'))
    ? { ...match, name: `public.${match.name}` } : match;
}

/** Records which read approvals apply and which were outgrown, leaving each rule and view receipt available. */
export function applyTableIntent(intent: IntentFile, nodes: AtlasNode[]): void {
  const entries = Object.entries(intent.tables ?? {}).reverse();
  const matching = (name: string) => {
    const matches = entries.filter(([entry, approval]) => typeof approval === 'string' ? tableEntryMatches(entry, name) : boundTableMatches(entry, name));
    const fullName = name.includes('.') ? name : `public.${name}`;
    return matches.find(([entry, approval]) => typeof approval !== 'string' && entry.trim().toLowerCase() === fullName.toLowerCase()) ?? matches[0];
  };
  const covers = (approval: TableApproval, read: TableReadAudience | undefined) =>
    typeof approval === 'string' || read !== undefined && (approval.read === 'anyone' || approval.read === read);
  for (const node of nodes) {
    if (node.kind !== 'type' || node.meta.typeKind !== 'table') continue;
    const meta = node.meta as unknown as TypeMeta;
    const entry = matching(node.name);
    if (entry) {
      const [, approval] = entry;
      const read = tableReadAudience(meta.tableRules?.select);
      if (covers(approval, read)) meta.sharedOnPurpose = { reason: typeof approval === 'string' ? approval : approval.reason, file: intent.path };
      else if (read === 'anyone') meta.readWidened = true;
    }
    for (const view of meta.exposedByViews ?? []) {
      const approved = matching(view.view)?.[1];
      if (approved === undefined) continue;
      const read = view.unsure ? undefined : view.audience === 'anon' ? 'anyone' : 'signed-in';
      if (covers(approved, read)) view.approved = true;
      else if (read === 'anyone') view.readWidened = true;
    }
  }
}

/** What a save did on disk. Refused saves throw, and the caller can recheck the code for the effect. */
export interface IntentWrite {
  /** The file written, absolute. */
  file: string;
  /** False when the entry was already there, so nothing changed on disk. */
  changed: boolean;
}

/**
 * Records one "This is intended" in the selected app's own atlas.json. When the app
 * has been inheriting workspace settings, the first local file starts with the
 * usable shared entries. Later saves leave both shared settings and other apps alone.
 * Table saves require the read audience established by the analysis, and a "secrets" save
 * must name the door and the key (`"GET /rotate#PARTNER_SECRET"`). A same-folder
 * replacement keeps readers from seeing a partially written file.
 */
export function writeIntent(
  scopeRoot: string,
  action: { key: 'intended' | 'guards' | 'public' | 'tables' | 'secrets'; value: string; reason?: string; read?: TableReadAudience },
  repoRoot?: string | null,
): IntentWrite {
  const root = path.resolve(repoRoot ?? scopeRoot);
  const directory = projectPath(root, path.resolve(scopeRoot));
  const file = path.join(directory, INTENT_FILE);
  const lock = path.join(directory, '.atlas.json.lock');
  let handle: number;
  try {
    handle = fs.openSync(lock, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error('Another save is using atlas.json. Try again in a moment.');
    }
    throw error;
  }
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink > 1)) throw new Error('atlas.json is linked or is not a regular file.');
    const obj = stat ? readIntentObject(directory) : inheritedEntries(root, directory);
    const value = action.value.trim();
    if (!value) throw new Error('Nothing to record: the entry is empty');
    if (action.key === 'secrets' && !splitSecretEntry(value).credential) {
      throw new Error(`Name the door and the key it sends, as in "${value}#PARTNER_SECRET": one approval covers one key, never everything a door sends`);
    }

    const key = action.key;
    const current = obj[key];
    if (key === 'intended' || key === 'tables' || key === 'secrets') {
      const reason = (action.reason ?? '').trim();
      if (!reason) {
        throw new Error(key === 'tables'
          ? `Say why the ${value} table is shared on purpose; the reason is what a reader sees`
          : key === 'secrets' ? `Say why ${secretEntryWords(value)} on purpose; the reason is what a reader sees`
          : `Say why ${value} is open on purpose; the reason is what a reader sees`);
      }
      if (key === 'tables') {
        const { read } = action;
        if (read !== 'anyone' && read !== 'signed-in') throw new Error(`App Atlas couldn’t tell who can read all rows in ${value}, so it couldn’t record a read approval.`);
        if (current !== undefined && !tableMap(current)) {
          throw new Error(`In atlas.json, "tables" should map ${TABLE_MAP}. Fix the existing entries before saving.`);
        }
        const previous = Object.hasOwn(current ?? {}, value) ? current?.[value] : undefined;
        if (stat && previous && typeof previous !== 'string' && previous.read === read && previous.reason === reason) return { file, changed: false };
        obj.tables = { ...current, [value]: { read, reason } };
      } else {
        if (current !== undefined && !reasonMap(current)) {
          throw new Error(`In atlas.json, "${key}" should map ${REASON_MAPS[key]}. Fix the existing entries before saving.`);
        }
        if (stat && Object.hasOwn(current ?? {}, value) && current?.[value] === reason) return { file, changed: false };
        obj[key] = { ...current, [value]: reason };
      }
    } else {
      if (current !== undefined && !stringList(current)) {
        throw new Error(`In atlas.json, "${key}" should be a list of names. Fix the existing entries before saving.`);
      }
      const list = current ?? [];
      if (stat && list.includes(value)) return { file, changed: false };
      obj[key] = list.includes(value) ? list : [...list, value];
    }
    replaceIntent(file, JSON.stringify(obj, null, 2) + '\n', stat?.mode);
    return { file, changed: true };
  } finally {
    fs.closeSync(handle);
    fs.unlinkSync(lock);
  }
}

function inheritedEntries(root: string, directory: string): Record<string, unknown> {
  if (fs.realpathSync(root) === directory) return {};
  const { intent } = loadIntent(root);
  if (!intent) return {};
  return Object.fromEntries(KNOWN_KEYS.filter((key) => Object.keys(intent[key] ?? {}).length).map((key) => [key, intent[key]]));
}

function readIntentObject(directory: string): Record<string, unknown> {
  const content = readProjectFile(directory, INTENT_FILE);
  let parsed: unknown;
  try {
    if (content === null) throw new Error();
    parsed = JSON.parse(content);
  } catch {
    throw new Error("App Atlas couldn't read atlas.json as JSON, so it left the file alone.");
  }
  if (!object(parsed)) throw new Error('atlas.json is not a JSON object.');
  return parsed;
}

function replaceIntent(file: string, content: string, mode?: number): void {
  const temporary = path.join(path.dirname(file), `.atlas.json-${randomUUID()}.tmp`);
  const handle = fs.openSync(temporary, 'wx', mode === undefined ? 0o600 : mode & 0o777);
  try {
    try {
      fs.writeFileSync(handle, content, 'utf8');
      if (mode !== undefined) fs.fchmodSync(handle, mode & 0o777);
      fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
    renameOver(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/**
 * Moves the finished file into place. On Windows a file another program holds open
 * can't be replaced (EPERM/EACCES/EBUSY), and a virus scanner or indexer often holds
 * a just-written file for a moment, so a few short retries come first. If it is still
 * held, the owner gets a plain sentence rather than a half-written file: writing in
 * place would give up the atomic replace that keeps atlas.json readable.
 */
function renameOver(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '')) throw err;
      if (attempt >= 4) throw new Error(`${path.basename(to)} is open in another program, so App Atlas couldn't update it. Close it there and try again.`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (attempt + 1));
    }
  }
}
