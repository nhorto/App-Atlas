/**
 * @fileoverview The per-file analysis cache — what makes the second run fast.
 *
 * Everything one file contributes to the atlas (its nodes, the edges that start inside
 * it, its boundary findings, the offsets of its declarations) is stored under a hash of
 * that file's text. A file nobody has edited is never parsed again.
 *
 * Two properties make that safe rather than merely fast:
 *
 * - **A slice belongs to one file.** Every edge a file produces starts inside it — an
 *   import it wrote, a reference from one of its own functions — so slices restore in
 *   any order and never collide.
 * - **Editing a file also invalidates whatever imports it.** Renaming an export in
 *   `db.ts` changes the id its callers point at, and only re-reading those callers can
 *   notice. One hop is enough for ordinary references. Next.js checks can be proved
 *   through an imported identity reader and client factory, so those runs follow
 *   imports back far enough to invalidate the proof as well.
 *
 * Anything project-wide that could change an answer — the tool version, the analysis
 * flags, the dependency list the boundary detectors are gated on, what the config files
 * say — is folded into one fingerprint. When that moves, the whole cache is discarded,
 * because working out which files a new detector would have changed is harder than
 * simply reading them all again.
 */
import fs from 'node:fs';
import { AtlasStore, atlasDbPath } from '../model/store.js';
import type { SliceRow } from '../model/store.js';
import { hashParts, hashText } from '../util/hash.js';
import type { FileSlice, PluginOptions } from './plugin.js';
import type { ProjectInfo, SourceFileRef } from './project.js';

export interface CachePlan {
  /** Files whose last result can be restored as-is. */
  reusable: Map<string, FileSlice>;
  /** Files that have to be read again. */
  stale: Set<string>;
  /** Text hash of every file in the project, computed on the way through. */
  hashes: Map<string, string>;
}

/**
 * Everything outside a single file that could change what analyzing it produces.
 * Deliberately blunt: the dependency list is in here because detectors are gated on it,
 * and the config signals are in here because a new cron in `vercel.json` becomes a door.
 */
/**
 * Bumped when a detector starts writing findings an older run could not have, inside the
 * same tool version — so a cache from before the change is read again rather than
 * restored without them. `stops-1` is the stop-the-caller rule (Week 1);
 * `supabase-functions-1` adds Supabase table rules and edge-function checks; `next-2`
 * adds Next.js identity and metadata findings; `next-3` reads awaited sign-in
 * helpers and redirect-only actions. `next-4` distinguishes verified sign-ins
 * from unverified Supabase sessions. `handlers-1` gives inline route handlers
 * their own box and points doors at named handlers in other files (Week 2).
 * `type-only-1` lets the file map hide files that only declare types.
 * `hono-1` records the Hono route tables and their mounting order (Week 4).
 * `hono-2` keeps fresh factory apps apart and follows the middleware's second argument.
 * `browser-credentials-1` traces keys a server hands to the browser (Week 4).
 */
const DETECTION_REVISION = 'supabase-functions-1+next-4+handlers-1+type-only-1+hono-2+browser-credentials-1';

/** A shared key for project settings that can change the findings in any cached file. */
export function fingerprintProject(project: ProjectInfo, toolVersion: string, options: PluginOptions): string {
  const deps = project.packageJson
    ? {
        ...(project.packageJson.dependencies as Record<string, string> | undefined),
        ...(project.packageJson.devDependencies as Record<string, string> | undefined),
      }
    : {};
  return hashParts(
    toolVersion,
    // Cloudflare Access is recognizable even without Wrangler config, so scripts
    // with unchanged config signals also need their outbound calls read again.
    'worker-boundaries',
    DETECTION_REVISION,
    String(options.followReferences),
    String(options.detectBoundaries),
    // Excluding a file this run does not just remove it — it can silently remove an
    // import edge from a file that stayed. Cheaper to start over than to reason about.
    JSON.stringify([...project.ignored].sort()),
    JSON.stringify(Object.keys(deps).sort()),
    JSON.stringify(project.signals),
    project.tsConfigPath ? readIfPresent(project.tsConfigPath) : '',
  );
}

export class AnalysisCache {
  private constructor(
    private readonly store: AtlasStore,
    private readonly fingerprint: string,
  ) {}

  /** Opens the cache beside the atlas. Never throws: a broken cache is an empty one. */
  static open(root: string, fingerprint: string): AnalysisCache | null {
    try {
      return new AnalysisCache(AtlasStore.open(atlasDbPath(root)), fingerprint);
    } catch {
      return null;
    }
  }

  /**
   * Decides what has to be read again. Hashing every file costs one pass over the
   * bytes; parsing one costs orders of magnitude more, so this trade is always worth
   * making — even on a first run, where it just finds nothing to reuse. Importers
   * are re-read up to the distance the active detector can follow.
   */
  plan(files: SourceFileRef[], importHops = 1): CachePlan {
    const hashes = new Map<string, string>();
    for (const file of files) {
      hashes.set(file.relPath, hashFile(file.absPath));
    }

    const index = this.store.readSliceIndex(this.fingerprint);
    const present = new Set(files.map((f) => f.relPath));

    const stale = new Set<string>();
    for (const file of files) {
      const cached = index.get(file.relPath);
      if (!cached || cached.hash !== hashes.get(file.relPath)) stale.add(file.relPath);
    }
    // A file that vanished still invalidates whoever imported it.
    const gone = [...index.keys()].filter((relPath) => !present.has(relPath));

    let changed = new Set([...stale, ...gone]);
    for (let hop = 0; hop < importHops && changed.size > 0; hop++) {
      const importers = new Set<string>();
      for (const [relPath, entry] of index) {
        if (stale.has(relPath) || !present.has(relPath)) continue;
        if (entry.imports.some((target) => changed.has(target))) importers.add(relPath);
      }
      for (const relPath of importers) stale.add(relPath);
      changed = importers;
    }

    const reusablePaths = files.map((f) => f.relPath).filter((relPath) => !stale.has(relPath));
    const payloads = this.store.readSlicePayloads(reusablePaths);
    const reusable = new Map<string, FileSlice>();
    for (const relPath of reusablePaths) {
      const json = payloads.get(relPath);
      if (!json) {
        stale.add(relPath);
        continue;
      }
      try {
        reusable.set(relPath, JSON.parse(json) as FileSlice);
      } catch {
        stale.add(relPath);
      }
    }

    return { reusable, stale, hashes };
  }

  /** Records this run's slices and forgets files that are no longer in the project. */
  save(slices: FileSlice[], keep: Set<string>): void {
    const rows: SliceRow[] = slices.map((slice) => ({
      relPath: slice.relPath,
      hash: slice.hash,
      imports: slice.imports,
      json: JSON.stringify(slice),
    }));
    this.store.writeSlices(this.fingerprint, rows, keep);
  }

  clear(): void {
    this.store.clearSlices();
  }

  close(): void {
    this.store.close();
  }
}

/** A file we cannot read is a file we have to try to read: an empty hash never matches. */
function hashFile(absPath: string): string {
  try {
    return hashText(fs.readFileSync(absPath, 'utf8'));
  } catch {
    return '';
  }
}

function readIfPresent(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}
