/**
 * @fileoverview Reads Cloudflare deployment settings so the map can show what reaches
 * a Worker, what the platform supplies, and what starts it on a schedule.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Node, ts, type SourceFile } from 'ts-morph';
import type { BoundaryDetector, EndpointFinding } from './boundaries/types.js';
import { toPosix } from '../util/paths.js';
import { buildIgnoreMatcher, type IgnoreMatcher } from './ignores.js';

/** A named Cloudflare resource the platform makes available to the Worker. */
export interface WorkerBinding {
  /** The name the code sees on `env` — `LIVE`, `MY_KV`. */
  name: string;
  /** The kind of resource Wrangler supplies, such as D1, R2, or Workers AI. */
  kind: string;
  /**
   * The class, namespace or bucket on the other end, when the config *names* one.
   *
   * A KV namespace is identified only by an opaque id, and `d3dc14b78c9f…` is not a
   * name — showing it as one puts a hex string where a reader expects to see what the
   * thing is called. Where there is no name, the binding's own name (`OG_CACHE`) is
   * the better label, and it is what the code greps for anyway.
   */
  target: string | null;
  /** The opaque identifier, when the config carries one. Evidence, not a label. */
  id: string | null;
}

/** A URL pattern or custom hostname Cloudflare sends to the Worker. */
export interface WorkerRoute {
  pattern: string;
  customDomain: boolean;
}

/** The deployment and settings read from one Wrangler file, with names only for secrets. */
export interface WorkerSignal {
  /** The Worker's name in the config — what it is called in the dashboard. */
  name: string | null;
  /** Repo-relative path of the config file. */
  configPath: string;
  /**
   * `main` exactly as the config writes it. This, not `entry`, is what makes a config
   * a Worker: OpenNext and every TypeScript Worker point `main` at a build artifact,
   * so on a fresh clone the file is simply not there yet. Deciding "is this a Worker"
   * on whether someone had run a build was how App Atlas came to report that
   * mirrorquiz — which runs entirely on Cloudflare — had no edge deploy at all (#29).
   */
  declaredEntry: string | null;
  /**
   * Repo-relative path of the entry script, resolved against the config's own folder
   * and only when the file is really there. A `main` pointing at a build artifact that
   * does not exist yet must not put a phantom file on the map.
   */
  entry: string | null;
  /** Cron expressions from `[triggers] crons`. */
  crons: string[];
  bindings: WorkerBinding[];
  routes: WorkerRoute[];
  workersDev: boolean | null;
  /** Queue names that deliver messages to this Worker. */
  queueConsumers: string[];
  vars: string[];
  secrets: string[];
  /** Example files near the config and the setting names they document. */
  examples: { path: string; names: string[] }[];
  /** Pages, not a Worker: a static site with no fetch handler of its own. */
  isPages: boolean;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const CONFIG_NAMES = ['wrangler.toml', 'wrangler.json', 'wrangler.jsonc'];

/**
 * A config that deploys code, as opposed to a Pages config that deploys files.
 *
 * The one place to ask the question, so no caller re-decides it as "has an entry file
 * on disk" and quietly stops finding Workers whose entry is built.
 */
export function isWorker(signal: WorkerSignal): boolean {
  return !signal.isPages && signal.declaredEntry !== null;
}

/** Finds the object a module Worker exports for Cloudflare to call. */
export function workerExportObject(source: SourceFile) {
  const assignment = source.getExportAssignments().find((item) => !item.isExportEquals());
  let expression: Node | undefined = assignment?.getExpression();
  if (expression && Node.isIdentifier(expression)) {
    const declaration = expression.getDefinitionNodes().find(Node.isVariableDeclaration);
    expression = declaration?.getInitializer();
  }
  while (expression && (Node.isAsExpression(expression) || Node.isSatisfiesExpression(expression)
    || Node.isParenthesizedExpression(expression))) {
    expression = expression.getExpression();
  }
  return expression && Node.isObjectLiteralExpression(expression) ? expression : undefined;
}

/** Creates the same schedule door from the config and from the handler when both are readable. */
export function workerCronFinding(worker: WorkerSignal, schedule: string): EndpointFinding {
  return {
    type: 'endpoint',
    endpointKind: 'cron',
    key: `worker-cron ${worker.configPath} ${schedule}`,
    name: `${schedule} (${worker.name ?? worker.declaredEntry})`,
    method: 'CRON',
    route: null,
    framework: 'Cloudflare Workers',
    writes: false,
    guards: [],
    schedule,
    site: {
      path: worker.configPath,
      line: 1,
      nodeId: null,
      snippet: `crons = ["${schedule}"]`,
    },
    handlerId: null,
  };
}

/** Connects configured cron triggers to the exported scheduled handler in the entry script. */
export const workerCronDetector: BoundaryDetector = {
  id: 'worker-cron',
  enabled: (ctx) => ctx.signals.workers.some((worker) => isWorker(worker) &&
    worker.entry === ctx.ref.relPath && worker.crons.length > 0),
  fileScan(ctx) {
    const receiver = workerExportObject(ctx.sf);
    const property = receiver?.getProperty('scheduled');
    const localFunction = (node: Node): boolean =>
      node.getSourceFile() === ctx.sf && (Node.isFunctionDeclaration(node) ||
        (Node.isVariableDeclaration(node) && isFunctionValue(node.getInitializer())));
    let handler: Node | undefined;
    if (Node.isMethodDeclaration(property)) {
      handler = property;
    } else if (Node.isShorthandPropertyAssignment(property)) {
      handler = property.getValueSymbol()?.getDeclarations().find(localFunction);
    } else if (Node.isPropertyAssignment(property)) {
      const value = property.getInitializer();
      if (isFunctionValue(value)) handler = property;
      else if (Node.isIdentifier(value)) handler = value.getDefinitionNodes().find(localFunction);
    } else if (!receiver) {
      handler = ctx.sf.getExportedDeclarations().get('scheduled')?.find(localFunction);
    }
    if (!handler) return;
    for (const worker of ctx.signals.workers) {
      if (!isWorker(worker) || worker.entry !== ctx.ref.relPath) continue;
      for (const schedule of worker.crons) {
        ctx.emit({
          ...workerCronFinding(worker, schedule),
          site: ctx.site(handler, 'scheduled()'),
          handlerId: ctx.enclosing(handler),
        });
      }
    }
  },
};

function isFunctionValue(node: Node | undefined): boolean {
  return Node.isArrowFunction(node) || Node.isFunctionExpression(node);
}

/** Directories that never hold a config worth reading. */
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.app-atlas',
  'dist',
  'build',
  'out',
  '.next',
  '.wrangler',
  '.venv',
  'venv',
  'coverage',
  'vendor',
]);

/**
 * Finds every wrangler config in the tree, not just the one at the root: a repo that
 * keeps its Worker in `worker/` — beside a Pages config at the top — is the normal
 * shape, and reading only the root would find the static site and miss the code.
 *
 * `SKIP_DIRS` is about where a config is worth looking for; `ignores` is about what the
 * caller said is not this app, and both have to hold. A wrangler config under an ignored
 * path is the sharpest version of the leak `ignores.ts` describes — it puts a route that
 * answers every URL on the map, and every store the config binds beside it.
 */
export function readWorkers(
  root: string,
  ignores: IgnoreMatcher = buildIgnoreMatcher(root),
  maxDepth = 3,
): WorkerSignal[] {
  const out: WorkerSignal[] = [];

  const walk = (dir: string, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (ignores.ignores(full)) continue;
      if (entry.isDirectory()) {
        if (depth >= maxDepth || SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        walk(full, depth + 1);
      } else if (CONFIG_NAMES.includes(entry.name)) {
        const signal = readOne(root, full, ignores);
        if (signal) out.push(signal);
      }
    }
  };

  walk(root, 0);
  return out.sort((a, b) => a.configPath.localeCompare(b.configPath));
}

function readOne(root: string, absPath: string, ignores: IgnoreMatcher): WorkerSignal | null {
  let text: string;
  try {
    text = fs.readFileSync(absPath, 'utf8');
  } catch {
    return null;
  }

  const configPath = toPosix(path.relative(root, absPath));
  const parsed = absPath.endsWith('.toml') ? readToml(text) : readJsonish(text);
  if (!parsed) return null;

  const main = typeof parsed.main === 'string' ? parsed.main : null;
  const isPages = typeof parsed.pages_build_output_dir === 'string';
  // A config that names neither a script nor a site is not a deploy target — a
  // fragment, or something else that happens to be called wrangler.toml.
  if (!main && !isPages) return null;

  return {
    name: typeof parsed.name === 'string' ? parsed.name : null,
    configPath,
    declaredEntry: main,
    entry: main ? resolveEntry(root, absPath, main) : null,
    crons: parsed.crons,
    bindings: parsed.bindings,
    routes: parsed.routes,
    workersDev: parsed.workersDev,
    queueConsumers: parsed.queueConsumers,
    vars: parsed.vars,
    secrets: [...new Set(parsed.secrets)],
    examples: readWorkerExamples(root, path.dirname(absPath), ignores),
    isPages,
  };
}

/**
 * `main` is relative to the config file, not to the repo root. Returns null unless the
 * file is actually on disk: a Worker built from TypeScript may name a `dist/` artifact
 * that only exists after a build, and a door hung on a file nobody can open is worse
 * than no door at all.
 */
function resolveEntry(root: string, configAbs: string, main: string): string | null {
  const base = path.dirname(configAbs);
  const candidates = [main, `${main}.ts`, `${main}.js`, path.join(main, 'index.ts'), path.join(main, 'index.js')];
  for (const candidate of candidates) {
    const abs = path.resolve(base, candidate);
    try {
      if (fs.statSync(abs).isFile()) return toPosix(path.relative(root, abs));
    } catch {
      /* try the next shape */
    }
  }
  return null;
}

interface ParsedConfig {
  main?: string;
  name?: string;
  pages_build_output_dir?: string;
  crons: string[];
  bindings: WorkerBinding[];
  routes: WorkerRoute[];
  workersDev: boolean | null;
  queueConsumers: string[];
  vars: string[];
  secrets: string[];
}

function emptyConfig(): ParsedConfig {
  return {
    crons: [], bindings: [], routes: [], workersDev: null, queueConsumers: [], vars: [], secrets: [],
  };
}

/** Which Wrangler table or array declares each named binding. */
const BINDING_TABLES: [string, string][] = [
  ['durable_objects.bindings', 'durable-object'],
  ['kv_namespaces', 'kv'],
  ['r2_buckets', 'r2'],
  ['d1_databases', 'd1'],
  ['queues.producers', 'queue'],
  ['vectorize', 'vectorize'],
  ['hyperdrive', 'hyperdrive'],
  ['ai', 'ai'],
  ['assets', 'assets'],
  ['services', 'service'],
  ['workflows', 'workflow'],
  ['analytics_engine_datasets', 'analytics-engine'],
  ['browser', 'browser'],
  ['images', 'images'],
  ['version_metadata', 'version-metadata'],
  ['mtls_certificates', 'mtls-certificate'],
  ['dispatch_namespaces', 'dispatch-namespace'],
  ['pipelines', 'pipeline'],
];

/** Reads Wrangler's TOML sections and arrays while keeping comment markers inside strings. */
function readToml(text: string): ParsedConfig {
  const out = emptyConfig();
  let section = '';
  let current: Record<string, unknown> = {};
  const flush = () => {
    const kind = BINDING_TABLES.find(([table]) => table === section)?.[1];
    if (kind) collectBinding(current, kind, out);
    if (section === 'routes') collectRoute(current, out);
    if (section === 'queues.consumers' && typeof current.queue === 'string') {
      out.queueConsumers.push(current.queue);
    }
    current = {};
  };

  let pending = '';
  for (const raw of text.split(/\r?\n/)) {
    const comment = /"(?:\\.|[^"\\])*"|'[^']*'|(#.*$)/g;
    let line = raw;
    for (const match of raw.matchAll(comment)) {
      if (!match[1]) continue;
      out.secrets.push(...secretNames(match[1].slice(1)));
      line = raw.slice(0, match.index);
    }
    line = (pending + ' ' + line).trim();
    if (!line) continue;
    const header = /^\[\[?([^\]]+)\]\]?$/.exec(line);
    if (header) {
      flush();
      section = header[1].trim();
      continue;
    }

    const pair = /^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*=\s*(.*)$/.exec(line);
    if (!pair) continue;
    const key = readTomlString(pair[1]) ?? pair[1];
    const rawValue = pair[2].trim();
    if (rawValue.startsWith('[') && !rawValue.endsWith(']')) {
      pending = line;
      continue;
    }
    pending = '';
    const value = readTomlString(rawValue) ?? (rawValue === 'true' ? true : rawValue === 'false' ? false : null);
    current[key] = value;

    if (section === 'vars' && ENV_NAME.test(key)) out.vars.push(key);
    if (section === 'triggers' && key === 'crons') out.crons.push(...tomlStrings(rawValue));
    if (section !== '') continue;
    if ((key === 'main' || key === 'name' || key === 'pages_build_output_dir') && typeof value === 'string') {
      out[key] = value;
    } else if (key === 'workers_dev' && typeof value === 'boolean') {
      out.workersDev = value;
    } else if (key === 'route' || key === 'routes') {
      for (const item of tomlEntries(rawValue)) collectRoute(item, out);
    } else if (key === 'vars' && rawValue.startsWith('{')) {
      for (const [, name] of tomlInlinePairs(rawValue)) if (ENV_NAME.test(name)) out.vars.push(name);
    } else {
      const kind = BINDING_TABLES.find(([table]) => table === key)?.[1];
      if (kind) for (const item of tomlEntries(rawValue)) collectBinding(item, kind, out);
    }
  }
  flush();
  return out;
}

function readTomlString(value: string): string | null {
  if (/^'[^']*'$/.test(value)) return value.slice(1, -1);
  if (!/^"(?:\\.|[^"\\])*"$/.test(value)) return null;
  try {
    return JSON.parse(value) as string;
  } catch {
    return null;
  }
}

function tomlStrings(value: string): string[] {
  return [...value.matchAll(/"(?:\\.|[^"\\])*"|'[^']*'/g)]
    .flatMap(([part]) => readTomlString(part) ?? []);
}

function tomlInlinePairs(value: string): RegExpStringIterator<RegExpExecArray> {
  // Values may contain commas and equals signs inside a quoted string.
  return value.matchAll(/(?:\{|,)\s*([A-Za-z0-9_-]+)\s*=\s*("(?:\\.|[^"\\])*"|'[^']*'|[^,}]+)/g);
}

function tomlEntries(value: string): unknown[] {
  // Routes mix simple strings and inline records. Bindings use inline records only.
  return [...value.matchAll(/\{(?:[^{}"']|"(?:\\.|[^"\\])*"|'[^']*')*\}|"(?:\\.|[^"\\])*"|'[^']*'/g)].map(([item]) => {
    if (!item.startsWith('{')) return readTomlString(item);
    return Object.fromEntries([...tomlInlinePairs(item)].map(([, key, raw]) => {
      const field = raw.trim();
      return [key, readTomlString(field) ?? (field === 'true' ? true : field === 'false' ? false : null)];
    }));
  });
}

/** Reads JSONC without treating comment markers or dangling commas inside strings as syntax. */
function readJsonish(text: string): ParsedConfig | null {
  const parsed = ts.parseConfigFileTextToJson('wrangler.jsonc', text);
  const json = parsed.error ? null : record(parsed.config);
  if (!json) return null;

  const out = emptyConfig();
  for (const key of ['main', 'name', 'pages_build_output_dir'] as const) {
    if (typeof json[key] === 'string') out[key] = json[key];
  }
  if (typeof json.workers_dev === 'boolean') out.workersDev = json.workers_dev;
  const triggers = record(json.triggers);
  if (Array.isArray(triggers?.crons)) {
    out.crons = triggers.crons.filter((cron): cron is string => typeof cron === 'string');
  }
  for (const [table, kind] of BINDING_TABLES) {
    const [group, key] = table.split('.');
    const entries = key ? record(json[group])?.[key] : json[group];
    for (const entry of Array.isArray(entries) ? entries : [entries]) collectBinding(entry, kind, out);
  }
  const consumers = record(json.queues)?.consumers;
  if (Array.isArray(consumers)) {
    out.queueConsumers = consumers.flatMap((item: unknown) => {
      const queue = record(item)?.queue;
      return typeof queue === 'string' ? [queue] : [];
    });
  }
  for (const route of [json.route, ...(Array.isArray(json.routes) ? json.routes : [])]) {
    collectRoute(route, out);
  }
  out.vars = Object.keys(record(json.vars) ?? {}).filter((name) => ENV_NAME.test(name));

  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text);
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia) {
      out.secrets.push(...secretNames(scanner.getTokenText().slice(2)));
    }
  }
  return out;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function collectBinding(value: unknown, kind: string, out: ParsedConfig): void {
  const entry = record(value);
  if (!entry) return;
  const name = kind === 'durable-object' ? entry.name ?? entry.binding : entry.binding;
  if (typeof name !== 'string' || !name) return;
  const target = [entry.class_name, entry.database_name, entry.bucket_name, entry.queue]
    .find((item): item is string => typeof item === 'string') ?? null;
  const id = [entry.database_id, entry.id].find((item): item is string => typeof item === 'string') ?? null;
  out.bindings.push({ name, kind, target, id });
}

function collectRoute(value: unknown, out: ParsedConfig): void {
  const route = record(value);
  const pattern = typeof value === 'string' ? value : route?.pattern;
  if (typeof pattern !== 'string' || !pattern) return;
  out.routes.push({ pattern, customDomain: route?.custom_domain === true });
}

function secretNames(comment: string): string[] {
  return comment.split(/\r?\n/).flatMap((line) => {
    const list = /^\s*\*?\s*(?:required\s+)?secrets?(?:\s*\(wrangler secret put\))?\s*:\s*(.*)/i.exec(line)?.[1];
    const command = /\bwrangler\s+secret\s+put\s+[`"']?([A-Z_][A-Z0-9_]*)\b/.exec(line)?.[1];
    const names = list?.replace(/\*\/$/, '').split(/\s*,\s*|\s+and\s+/i) ?? [];
    return [...names.map((name) => name.trim().replace(/^[`"']|[`"']$/g, '')), ...(command ? [command] : [])]
      .filter((name) => /^[A-Z_][A-Z0-9_]*$/.test(name));
  });
}

function readWorkerExamples(root: string, directory: string, ignores: IgnoreMatcher): WorkerSignal['examples'] {
  return ['.dev.vars.example', '.env.example'].flatMap((example) => {
    const file = path.join(directory, example);
    if (ignores.ignores(file)) return [];
    try {
      const names = [...fs.readFileSync(file, 'utf8').matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)]
        .map(([, name]) => name);
      return [{ path: toPosix(path.relative(root, file)), names: [...new Set(names)] }];
    } catch {
      return [];
    }
  });
}
