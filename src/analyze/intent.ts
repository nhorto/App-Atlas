/**
 * @fileoverview The project's own word about its doors: `atlas.json`, read from the app
 * being analyzed (or the repo root above it) and checked against the code on every run.
 *
 * ```json
 * {
 *   "guards": ["requireAgent", "requireOrch", "requirePerson"],
 *   "public": ["/api/auth/*", "/api/e/:token"],
 *   "intended": { "GET /api/me": "Returns null when signed out; that is fine." },
 *   "tables": { "menu": "The menu is meant to be read by anyone." }
 * }
 * ```
 *
 * The file teaches App Atlas names and intentions; it never overrides what the code
 * shows. A guard listed here makes a door checked only when the handler really calls it
 * first — and never when it is a session read or a function App Atlas read and saw let
 * callers through. A table listed under "tables" is shared on purpose for *reading*;
 * writing to it is never approved that way. A name or a path that matches nothing is
 * reported in plain words, so a stale entry is noticed instead of silently trusted.
 * Typically an agent proposes the entries and the owner approves them.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { IntentFile } from '../model/access.js';
import { patternMatches, rejectedGuard, tableEntryMatches } from '../model/access.js';
import type { AtlasNode, EndpointMeta } from '../model/types.js';
import { toPosix } from '../util/paths.js';

/**
 * The name of the project's own file about its doors. Looked for in the analyzed app's
 * folder, then at the repo root. Not to be confused with `.app-atlas/atlas.json`, the
 * export App Atlas writes for itself.
 */
export const INTENT_FILE = 'atlas.json';

/** The keys App Atlas reads in `atlas.json`. A file with none of them is somebody else's. */
const KNOWN_KEYS = ['guards', 'public', 'intended', 'tables'];

/**
 * The result of looking for `atlas.json`: the usable part of the file, or nothing, and
 * the problems with it in plain words. A broken file never stops an analysis; it shows
 * up as a warning, and whatever could be read is still used.
 */
export interface LoadedIntent {
  /** The file's usable contents, or null when there is no file or none of it was usable. */
  intent: IntentFile | null;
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
    if (!fs.existsSync(file)) continue;
    const shown = toPosix(path.relative(repoRoot ?? scopeRoot, file)) || INTENT_FILE;
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      return { intent: null, warnings: [`${shown} could not be read as JSON (${(err as Error).message}), so it was ignored`] };
    }
    return parseIntent(raw, shown);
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
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { intent: null, warnings: [`${shown} is not a JSON object, so it was ignored`] };
  }
  const obj = raw as Record<string, unknown>;
  // Somebody else's `atlas.json` (a MongoDB Atlas config, say) is not ours to complain about.
  if (!KNOWN_KEYS.some((key) => key in obj)) return { intent: null, warnings: [] };
  const strings = (key: string): string[] => {
    const value = obj[key];
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
      warnings.push(`${shown}: "${key}" should be a list of strings, so it was ignored`);
      return [];
    }
    return value as string[];
  };
  const guards = strings('guards');
  const publicPaths = strings('public');
  const reasons = (key: string, what: string): Record<string, string> => {
    const value = obj[key];
    if (value === undefined) return {};
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.values(value).some((v) => typeof v !== 'string')) {
      warnings.push(`${shown}: "${key}" should map ${what}, so it was ignored`);
      return {};
    }
    return value as Record<string, string>;
  };
  const intended = reasons('intended', 'a door to the reason it is open');
  const tables = reasons('tables', 'a table to the reason its rows are shared');
  for (const key of Object.keys(obj)) {
    if (![...KNOWN_KEYS, '$schema'].includes(key)) {
      warnings.push(`${shown}: "${key}" is not something App Atlas reads (it knows guards, public, intended and tables)`);
    }
  }
  return { intent: { path: shown, guards, public: publicPaths, intended, tables }, warnings };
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
 * — or never meant what it seemed to — is said out loud rather than trusted.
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
  const tableNodes = nodes.filter((node) => node.kind === 'type' && node.meta.typeKind === 'table');
  // Views count as names too: "tables" can declare a view shared on purpose. Read before
  // the analyzer removes a declared view from its table, so the entry that did it matches.
  const tables = [
    ...tableNodes.map((node) => node.name),
    ...tableNodes.flatMap((node) => ((node.meta.exposedByViews ?? []) as { view: string }[]).map((v) => v.view)),
  ];
  for (const entry of Object.keys(intent.tables ?? {})) {
    if (!tables.some((table) => tableEntryMatches(entry, table))) {
      warnings.push(`${intent.path} says the ${entry} table is shared on purpose, but App Atlas found no table by that name`);
    }
  }
  return warnings;
}

/** What `writeIntent` did, for the CLI and the browser to say. */
export interface IntentWrite {
  /** The file written, absolute. */
  file: string;
  /** False when the entry was already there, so nothing changed on disk. */
  changed: boolean;
}

/**
 * Records one "This is intended" in `atlas.json`: a door with its reason, a guard name,
 * a public pattern, or a table whose rows are shared on purpose (with its reason). Used by `app-atlas intend`, the browser's button and the MCP
 * tool, so all three write the file the same way.
 *
 * It edits the file the analysis would read (the app's folder first, then the repo
 * root), and creates one in the app's folder when there is none. Keys App Atlas doesn't
 * own are kept as they were, because the file is the owner's, and an existing reason for
 * the same door (or table) is replaced rather than duplicated. It refuses, with a plain message, a
 * file that isn't a JSON object rather than overwrite something it doesn't understand.
 *
 * Writing the file is the whole job: the next analysis reads it and verifies it against
 * the code (`verifyIntent`), so an entry never makes a door look checked on its own say-so.
 */
export function writeIntent(
  scopeRoot: string,
  action: { key: 'intended' | 'guards' | 'public' | 'tables'; value: string; reason?: string },
  repoRoot?: string | null,
): IntentWrite {
  const candidates = [scopeRoot, ...(repoRoot && path.resolve(repoRoot) !== path.resolve(scopeRoot) ? [repoRoot] : [])];
  const file = candidates.map((dir) => path.join(dir, INTENT_FILE)).find((f) => fs.existsSync(f)) ?? path.join(scopeRoot, INTENT_FILE);
  let obj: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`${file} is not a JSON object, so App Atlas won't change it`);
    }
    obj = raw as Record<string, unknown>;
  }
  const value = action.value.trim();
  if (!value) throw new Error('Nothing to record: the entry is empty');
  let changed = false;
  if (action.key === 'intended' || action.key === 'tables') {
    const reason = (action.reason ?? '').trim();
    if (!reason) {
      throw new Error(action.key === 'tables'
        ? `Say why the ${value} table is shared on purpose; the reason is what a reader sees`
        : `Say why ${value} is open on purpose; the reason is what a reader sees`);
    }
    const current = obj[action.key];
    const map = (current && typeof current === 'object' && !Array.isArray(current) ? current : {}) as Record<string, string>;
    if (map[value] !== reason) {
      obj[action.key] = { ...map, [value]: reason };
      changed = true;
    }
  } else {
    const list = Array.isArray(obj[action.key]) ? (obj[action.key] as unknown[]).filter((v): v is string => typeof v === 'string') : [];
    if (!list.includes(value)) {
      obj[action.key] = [...list, value];
      changed = true;
    }
  }
  if (changed) fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n');
  return { file, changed };
}
