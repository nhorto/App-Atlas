/**
 * @fileoverview The local server.
 *
 * Serves the built web app plus a small API for reading the atlas and recording intended behavior. Everything
 * stays on the machine — the server binds to loopback and never phones home.
 *
 * Each endpoint returns one *slice* of the graph rather than the whole thing, which
 * is what keeps the canvas honest on large repos.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeProject } from '../analyze/index.js';
import { resolveTableRead, writeIntent } from '../analyze/intent.js';
import { buildReport, isSentToBrowserItem, reportItems, type IntentAction, type Report } from '../model/report.js';
import { TABLE_OPERATIONS, type TableOperation } from '../model/tables.js';
import { protectAtlasSource } from '../model/source-disclosure.js';
import type { Atlas } from '../model/types.js';
import type { ScopeRecord } from '../model/store.js';
import { buildBoundaryView } from '../model/boundary.js';
import { traceError } from '../model/errortrace.js';
import { exampleTrace } from '../model/exampletrace.js';
import { buildFlow, listDoors } from '../model/flow.js';
import { AtlasGraph } from '../model/graph.js';
import { buildInsights } from '../model/insights.js';
import { installedPackages } from '../model/packages.js';
import { bundleMaps } from '../model/sourcemap.js';
import { buildTours, tourFor } from '../model/tours.js';
import { buildTypeView } from '../model/typeview.js';
import { readReceiptSource, readSource } from './source.js';
import { ErrorHelper } from './errorhelp.js';
import { Explainer } from './explain.js';
import type { AiServerOptions } from './explain.js';

/** The running local app and the controls used to keep its analysis current. */
export interface ServerHandle {
  url: string;
  port: number;
  close(): Promise<void>;
  /**
   * Swap in a freshly analyzed atlas and tell every open page about it (`--watch`).
   * `scopeId` names which app changed in a monorepo; omit it when there is only one.
   */
  update(atlas: Atlas, scopeId?: string): void;
  /** Recheck the project with the same settings used to open it. */
  refresh(): Promise<Atlas>;
}

/** One app inside a workspace, and the atlas of it. */
export interface ScopeAtlas {
  scope: ScopeRecord;
  atlas: Atlas;
}

/** What project to show and how to recheck it after recording intended behavior. */
export interface ServeOptions {
  /** The atlas shown when nobody has picked a scope. */
  atlas: Atlas;
  /**
   * Every app in the workspace, when this is a monorepo. Empty for an ordinary repo,
   * which is also what makes the switcher disappear rather than showing one option.
   */
  scopes?: ScopeAtlas[];
  port?: number;
  host?: string;
  /** Settings for explain-on-click. Defaults to on, using whatever backend is found. */
  ai?: AiServerOptions;
  /** The workspace folder, where an app may inherit a shared atlas.json. */
  repoRoot?: string;
  /** Use the caller’s analysis settings, including any workspace choices. */
  reanalyze?: () => Promise<{ atlas: Atlas; scopes: ScopeAtlas[] }>;
}

/** The id the default scope answers to. Empty because a single-app repo has no name for it. */
const DEFAULT_SCOPE = '';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

/** Location of the built web app (dist/web), relative to this compiled module. */
export function webRootPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '../../web');
}

/** A graph and its report are replaced together whenever a fresh atlas arrives. */
class Snapshot {
  readonly graph: AtlasGraph;
  private readonly atlas: Atlas;
  private cachedReport?: Report;

  constructor(atlas: Atlas) {
    this.atlas = protectAtlasSource(atlas);
    this.graph = new AtlasGraph(this.atlas);
  }

  get report(): Report {
    return this.cachedReport ??= buildReport(this.atlas);
  }
}

 /** Opens the local browser app and keeps every connected reader in sync with new analyses. */
export async function startServer(options: ServeOptions): Promise<ServerHandle> {
  const host = options.host ?? '127.0.0.1';
  const webRoot = webRootPath();
  const listeners = new Listeners();

  const snapshots = new Map<string, Snapshot>();
  snapshots.set(DEFAULT_SCOPE, new Snapshot(options.atlas));
  for (const entry of options.scopes ?? []) snapshots.set(entry.scope.id, new Snapshot(entry.atlas));
  const scopeList = (options.scopes ?? []).map((entry) => entry.scope);

  // A bookmarked app that has gone away can still open the default app for reading.
  const snapshotFor = (id: string | null) => snapshots.get(id ?? DEFAULT_SCOPE) ?? snapshots.get(DEFAULT_SCOPE)!;
  const explainer = new Explainer(options.ai ?? { enabled: true });
  const errorHelper = new ErrorHelper(options.ai ?? { enabled: true });

  const publish = (atlas: Atlas, scopeId = DEFAULT_SCOPE) => {
    listeners.broadcast({ scope: scopeId, name: atlas.meta.name, generatedAt: atlas.meta.generatedAt, stats: atlas.meta.stats });
  };
  const update = (atlas: Atlas, scopeId = DEFAULT_SCOPE) => {
    snapshots.set(scopeId, new Snapshot(atlas));
    publish(atlas, scopeId);
  };

  // Serialize browser saves and watch rebuilds. Otherwise a slower, older analysis
  // could overwrite a newer one or compare against a half-finished run.
  let pending: Promise<unknown> = Promise.resolve();
  const enqueue = <T,>(work: () => Promise<T>): Promise<T> => {
    const next = pending.then(work);
    pending = next.catch(() => undefined);
    return next;
  };

  const refresh = async (announce = true): Promise<Atlas> => {
    const analyze = async (root: string) => (await analyzeProject(root, { repoRoot: options.repoRoot })).atlas;
    const result = options.reanalyze ? await options.reanalyze() : {
      atlas: await analyze(snapshotFor(null).graph.meta.root),
      scopes: await Promise.all(scopeList.map(async (scope) => ({
        scope, atlas: await analyze(snapshotFor(scope.id).graph.meta.root),
      }))),
    };
    scopeList.splice(0, scopeList.length, ...result.scopes.map((entry) => entry.scope));
    // Replace the whole workspace before any browser can fetch again.
    snapshots.clear();
    for (const entry of result.scopes) snapshots.set(entry.scope.id, new Snapshot(entry.atlas));
    snapshots.set(DEFAULT_SCOPE, new Snapshot(result.atlas));
    if (announce) publish(result.atlas);
    return result.atlas;
  };

  const recordIntent: RecordIntent = (scopeId, action) => enqueue(async () => {
    if (action.key === 'tables') {
      try {
        await refresh(false);
      } catch {
        return { status: 500, error: 'App Atlas couldn’t recheck who can read this. Try again before approving it.' };
      }
    }
    const snapshot = snapshots.get(scopeId ?? DEFAULT_SCOPE);
    if (!snapshot) return { status: 404, error: 'That app has moved. Reload the page and pick it again.' };
    try {
      if (action.key === 'tables') {
        const table = resolveTableRead(snapshot.graph.allNodes(), action.value);
        if (!table) return { status: 400, error: `App Atlas found no table or view named ${action.value}.` };
        // The browser sends the audience it showed; a save without one approves nothing
        // the owner saw, so it is refused rather than filled in from a fresh analysis.
        if (action.read !== table.read) {
          return { status: 409, error: 'Who can read this has changed. Reload the page and check the rule before approving it.' };
        }
        action = { ...action, value: table.name, read: table.read };
      }
      // A key sent on purpose is approved from a finding on the page. An entry naming no
      // current finding would sit in atlas.json and silence a future one unseen.
      if (action.key === 'secrets' && !reportItems(snapshot.report).some((item) => item.intent?.key === 'secrets' && item.intent.value === action.value.trim())) {
        return { status: 409, error: 'App Atlas no longer finds that key being sent. Reload the page and check again.' };
      }
      writeIntent(snapshot.graph.meta.root, action, options.repoRoot);
    } catch (err) {
      return { status: 400, error: (err as Error).message };
    }
    let rechecked: Atlas;
    try {
      rechecked = await refresh(false);
    } catch {
      return { status: 500, error: 'Recorded in atlas.json, but App Atlas couldn’t check the app again. Try saving again.' };
    }
    const updated = snapshots.get(scopeId ?? DEFAULT_SCOPE);
    if (!updated) return { status: 409, error: 'Recorded in atlas.json, but App Atlas couldn’t read this app again.' };
    const { report, graph } = updated;
    const entry = action.value.trim();
    const intent = graph.meta.intentFile;
    const tableApproval = Object.hasOwn(intent?.tables ?? {}, entry) ? intent?.tables?.[entry] : undefined;
    const loaded = action.key === 'tables'
      ? typeof tableApproval === 'object' && tableApproval.read === action.read && tableApproval.reason === action.reason?.trim()
      : action.key === 'guards' || action.key === 'public' ? intent?.[action.key].includes(entry)
        : Object.hasOwn(intent?.[action.key] ?? {}, entry) && intent?.[action.key]?.[entry] === action.reason?.trim();
    const verification = action.key !== 'tables' ? intentWarning(report.intentWarnings, entry) : undefined;
    const stillReported = reportItems(report).some((item) => item.intent?.key === action.key && (
      item.intent.value === entry || action.key === 'tables' && `public.${item.intent.value}` === entry
    ));
    const warning = verification ?? (!loaded || stillReported ? 'The entry was recorded, but it did not change what App Atlas found.' : undefined);
    // A failed save can coincide with the door moving. Keep its form in the browser
    // so the person still has their reason and can read the warning.
    if (!warning) publish(rechecked);
    return { status: 200, result: { report, applied: !warning, warning } };
  });

  const server = http.createServer((req, res) => {
    try {
      handleRequest(req, res, snapshotFor, scopeList, webRoot, explainer, errorHelper, listeners, recordIntent);
    } catch (err) {
      sendJson(res, 500, { error: (err as Error).message });
    }
  });

  const port = await listen(server, host, options.port ?? 4477);

  return {
    url: `http://${host}:${port}`,
    port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        // An open event stream never ends on its own, so the server would wait forever
        // for it. Hang them up first, then close.
        listeners.closeAll();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
    update,
    refresh: () => enqueue(refresh),
  };
}

/**
 * The open pages, waiting to be told the code changed.
 *
 * Server-sent events rather than a websocket: the traffic only goes one way, it is a
 * dozen lines over the http server we already have, and the browser reconnects by
 * itself when the CLI is restarted.
 */
class Listeners {
  private readonly open = new Set<http.ServerResponse>();
  private heartbeat: NodeJS.Timeout | null = null;

  add(res: http.ServerResponse): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    });
    res.write('retry: 2000\n\n');
    this.open.add(res);
    res.on('close', () => {
      this.open.delete(res);
      if (this.open.size === 0 && this.heartbeat) {
        clearInterval(this.heartbeat);
        this.heartbeat = null;
      }
    });
    // A silent connection gets closed by whatever sits in the middle; a comment every
    // twenty seconds costs nothing and keeps it up. `unref` so it never holds the CLI open.
    if (!this.heartbeat) {
      this.heartbeat = setInterval(() => {
        for (const client of this.open) client.write(': ping\n\n');
      }, 20_000);
      this.heartbeat.unref();
    }
  }

  broadcast(payload: unknown): void {
    const data = JSON.stringify(payload);
    for (const client of this.open) client.write(`event: atlas\ndata: ${data}\n\n`);
  }

  closeAll(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    for (const client of this.open) client.end();
    this.open.clear();
  }
}

/** Binds to the requested port, walking forward if it is taken. */
function listen(server: http.Server, host: string, preferred: number): Promise<number> {
  return new Promise((resolve, reject) => {
    let attempt = 0;
    const tryPort = (port: number) => {
      const onError = (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE' && attempt < 20) {
          attempt++;
          server.removeListener('error', onError);
          tryPort(port + 1);
        } else {
          reject(err);
        }
      };
      server.once('error', onError);
      server.listen(port, host, () => {
        server.removeListener('error', onError);
        const address = server.address();
        resolve(address && typeof address !== 'string' ? address.port : port);
      });
    };
    tryPort(preferred);
  });
}

function intentWarning(warnings: string[], entry: string): string | undefined {
  const escaped = entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const named = new RegExp(`(?:^|[\\s"'\\x60“‘])${escaped}(?=$|[\\s,"'\\x60”’]|[.!?]$)`);
  return warnings.find((warning) => named.test(warning));
}

type RecordIntent = (scopeId: string | null, action: IntentAction) => Promise<
  { status: 200; result: { report: Report; applied: boolean; warning?: string } } |
  { status: 400 | 404 | 409 | 500; error: string }
>;

function handleRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  snapshotFor: (id: string | null) => Snapshot,
  scopes: ScopeRecord[],
  webRoot: string,
  explainer: Explainer,
  errorHelper: ErrorHelper,
  listeners: Listeners,
  recordIntent: RecordIntent,
): void {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const pathname = decodeURIComponent(url.pathname);

  if (pathname.startsWith('/api/')) {
    if (!localHost(req)) return sendJson(res, 403, { error: 'Open App Atlas at its local address.' });
    // Every view answers for one app. In an ordinary repo there is only one, and the
    // parameter is never sent.
    const scopeId = url.searchParams.get('scope');
    const snapshot = snapshotFor(scopeId);
    const { graph } = snapshot;
    switch (pathname) {
      case '/api/health':
        return sendJson(res, 200, { ok: true, name: graph.meta.name });

      /** The apps in a workspace. Empty for an ordinary repo, which hides the switcher. */
      case '/api/scopes':
        // Each app's problem count, so the browser opens on the app that needs looking at.
        return sendJson(res, 200, { scopes: scopes.map((scope) => ({ ...scope, problems: snapshotFor(scope.id).report.problemCount })) });

      /** Stays open for as long as the page does; used by `--watch`. */
      case '/api/events':
        return listeners.add(res);

      case '/api/ai':
        return sendJson(res, 200, explainer.status());

      /**
       * The one endpoint that does work rather than answering from memory: it may
       * start an agent CLI and will take a few seconds. Kept a GET because it is
       * idempotent — the second click on the same unchanged code is a cache hit.
       */
      case '/api/explain': {
        const id = url.searchParams.get('id') ?? '';
        void explainer.explain(id, graph).then(
          (result) => sendJson(res, 'error' in result ? 400 : 200, result),
          (err: Error) => sendJson(res, 500, { error: err.message }),
        );
        return;
      }

      case '/api/report':
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'Read the report with GET.' });
        return sendJson(res, 200, snapshot.report);

      case '/api/intent':
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'Save intended behavior with POST.' });
        if (!localWrite(req)) return sendJson(res, 403, { error: 'Save from the local App Atlas page.' });
        if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
          return sendJson(res, 415, { error: 'Send the reason as JSON.' });
        }
        void readJson(req).then(async (body) => {
          const { action } = (body ?? {}) as { action?: unknown };
          if (!isIntentAction(action)) return sendJson(res, 400, { error: 'Choose something to record first.' });
          const result = await recordIntent(scopeId, action);
          return sendJson(res, result.status, result.status === 200 ? result.result : { applied: false, error: result.error });
        }, () => sendJson(res, 400, { error: 'App Atlas couldn’t read that request as JSON.' }))
          .catch(() => sendJson(res, 500, { error: 'App Atlas couldn’t finish recording this.' }));
        return;

      case '/api/overview':
        return sendJson(res, 200, graph.getOverview());

      case '/api/boundaries':
        return sendJson(res, 200, buildBoundaryView(graph));

      case '/api/insights':
        return sendJson(res, 200, buildInsights(graph));

      case '/api/types':
        return sendJson(res, 200, buildTypeView(graph));

      case '/api/tours':
        return sendJson(res, 200, { tours: buildTours(graph) });

      /**
       * The walkthrough for one thing, built when the reader opens it. Not part of
       * `/api/tours` because a repo with 760 doors would ship 760 walkthroughs to
       * answer a question about one of them.
       */
      case '/api/tour': {
        const id = url.searchParams.get('id') ?? '';
        const tour = tourFor(graph, id);
        if (!tour) return sendJson(res, 404, { error: 'No walkthrough for this one.' });
        return sendJson(res, 200, tour);
      }

      /** Every way in, for the list the trace view is chosen from. */
      case '/api/doors':
        return sendJson(res, 200, listDoors(graph));

      /**
       * Where one door leads. Separate from `/api/doors` for the reason `/api/tour` is
       * separate from `/api/tours`: following every door up front would walk the whole
       * reference graph once per way in to answer a question about one of them.
       */
      case '/api/flow': {
        const id = url.searchParams.get('id') ?? '';
        const flow = buildFlow(graph, id);
        if (!flow) return sendJson(res, 404, { error: `Not a way in: ${id}` });
        return sendJson(res, 200, flow);
      }

      /**
       * A pasted error, placed on the map. POST because a stack trace is far past what
       * belongs in a query string, and because it is the one request here carrying
       * something the reader typed rather than something the atlas already knows.
       */
      case '/api/trace': {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'Paste an error with POST.' });
        void readBody(req).then(
          (pasted) => {
            if (!pasted.trim()) return sendJson(res, 400, { error: 'Nothing was pasted.' });
            sendJson(res, 200, traceError(graph, pasted, bundleMaps(graph.meta.root), installedPackages(graph.meta.root)));
          },
          (err: Error) => sendJson(res, 500, { error: err.message }),
        );
        return;
      }

      /**
       * What to show in the paste box before anybody has pasted anything: a stack built
       * out of this project's own files rather than the wine-cellar app the placeholder
       * used to name (#214). GET, and separate from `/api/trace`, because it is a fact
       * the atlas already holds rather than an answer to something the reader typed.
       */
      case '/api/trace/example':
        return sendJson(res, 200, exampleTrace(graph));

      /**
       * The closing paragraph for a traced error — the only generated thing in this
       * feature. The path is recomputed here rather than taken from the request, so
       * what the model is shown is what the compiler found and not what a browser
       * claimed it found.
       */
      case '/api/trace/explain': {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'Post the trace to explain.' });
        void readBody(req).then(
          (pasted) => {
            if (!pasted.trim()) return sendJson(res, 400, { error: 'Nothing was pasted.' });
            void errorHelper
              .explainTrace(graph, pasted)
              .then((result) => sendJson(res, 'error' in result ? 400 : 200, result));
          },
          (err: Error) => sendJson(res, 500, { error: err.message }),
        );
        return;
      }

      /**
       * Where to start when the paste has no frames in it. The candidates are searched
       * out of the atlas before the model sees them, so it chooses among real things
       * rather than producing a path.
       */
      case '/api/trace/start': {
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'Post the description.' });
        void readBody(req).then(
          (described) => {
            if (!described.trim()) return sendJson(res, 400, { error: 'Nothing was pasted.' });
            void errorHelper
              .guessStart(graph, described)
              .then((result) => sendJson(res, 'error' in result ? 400 : 200, result));
          },
          (err: Error) => sendJson(res, 500, { error: err.message }),
        );
        return;
      }

      /** The code behind one step of a walkthrough, read from disk on demand. */
      case '/api/source': {
        // A receipt can point at a different file from the map target. Only allow
        // locations from the report, and never open the value behind a secret finding. A key
        // sent to the browser at runtime is the exception: its lines read and send the key,
        // they don't hold it, and they still pass the same live secret check. Text written
        // beside the key on those lines is hidden when the file is read (`readSourceFile`).
        const receiptId = url.searchParams.get('item');
        if (receiptId !== null) {
          const item = snapshot.report.questions.flatMap((question) => question.items).find((one) => one.id === receiptId);
          const receipt = item?.receipt[Number(url.searchParams.get('receipt'))];
          if (!item || !receipt) return sendJson(res, 404, { error: 'This evidence is no longer in the report.' });
          const slice = readReceiptSource(graph.meta.root, receipt.path, receipt.line, graph.meta.secretFindings, item.question === 'secrets' && !isSentToBrowserItem(item));
          if (!slice) return sendJson(res, 404, { error: 'App Atlas couldn’t open this line.' });
          return sendJson(res, 200, slice);
        }

        const tableId = url.searchParams.get('table');
        if (tableId !== null) {
          const table = snapshot.report.tables?.find((one) => one.id === tableId);
          const operation = url.searchParams.get('operation') as TableOperation;
          const receipt = TABLE_OPERATIONS.includes(operation) && table?.cells[operation].receipt[Number(url.searchParams.get('receipt'))];
          if (!receipt) return sendJson(res, 404, { error: 'This evidence is no longer in the report.' });
          const slice = readReceiptSource(graph.meta.root, receipt.path, receipt.line, graph.meta.secretFindings, false);
          if (!slice) return sendJson(res, 404, { error: 'App Atlas couldn’t open this line.' });
          return sendJson(res, 200, slice);
        }

        const id = url.searchParams.get('id') ?? '';
        const node = graph.getNodeById(id);
        if (!node) return sendJson(res, 404, { error: `Unknown node: ${id}` });
        const slice = readSource(graph.meta.root, node, 60, graph.meta.secretFindings);
        if (!slice) return sendJson(res, 404, { error: 'No source for this one.' });
        return sendJson(res, 200, slice);
      }

      case '/api/level': {
        const id = url.searchParams.get('id') || graph.rootId;
        if (!graph.getNodeById(id)) return sendJson(res, 404, { error: `Unknown node: ${id}` });
        return sendJson(res, 200, graph.getLevel(id));
      }

      case '/api/node': {
        const id = url.searchParams.get('id') ?? '';
        const view = graph.getNode(id);
        if (!view) return sendJson(res, 404, { error: `Unknown node: ${id}` });
        return sendJson(res, 200, view);
      }

      case '/api/search': {
        const q = url.searchParams.get('q') ?? '';
        return sendJson(res, 200, { results: graph.search(q) });
      }

      default:
        return sendJson(res, 404, { error: 'Unknown endpoint' });
    }
  }

  serveStatic(pathname, res, webRoot);
}

function serveStatic(pathname: string, res: http.ServerResponse, webRoot: string): void {
  if (!fs.existsSync(webRoot)) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      `<!doctype html><meta charset="utf-8"><title>App Atlas</title>
       <body style="font-family:system-ui;padding:3rem;max-width:40rem;margin:auto">
       <h1>The web app isn't built yet</h1>
       <p>Run <code>npm run build:web</code> in the App Atlas repo, then reload.</p>
       <p>The API is live in the meantime — try <a href="/api/overview">/api/overview</a>.</p>`,
    );
    return;
  }

  const requested = pathname === '/' ? '/index.html' : pathname;
  const candidate = path.join(webRoot, requested);
  const resolved = path.resolve(candidate);

  // Never serve outside the web root, whatever the URL claims.
  if (!resolved.startsWith(path.resolve(webRoot))) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  const file = fs.existsSync(resolved) && fs.statSync(resolved).isFile() ? resolved : path.join(webRoot, 'index.html');
  if (!fs.existsSync(file)) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  const ext = path.extname(file).toLowerCase();
  res.writeHead(200, {
    'content-type': MIME[ext] ?? 'application/octet-stream',
    'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
  });
  fs.createReadStream(file).pipe(res);
}

/** How much JSON to accept for a pasted error or a reason. */
const MAX_BODY_BYTES = 512 * 1024;

/** Allows API requests addressed directly to a local App Atlas server. */
function localHost(req: http.IncomingMessage): boolean {
  return /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(req.headers.host ?? '');
}

/** Accepts writes from the local socket and this page's origin. */
function localWrite(req: http.IncomingMessage): boolean {
  const remote = req.socket.remoteAddress;
  if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') return false;
  return localHost(req) && (req.headers.origin === undefined || req.headers.origin === `http://${req.headers.host}`);
}

function isIntentAction(value: unknown): value is IntentAction {
  if (!value || typeof value !== 'object') return false;
  const { key, value: entry, reason, read } = value as Partial<IntentAction>;
  return (key === 'intended' || key === 'guards' || key === 'public' || key === 'tables' || key === 'secrets')
    && typeof entry === 'string' && (reason === undefined || typeof reason === 'string')
    && (read === undefined || key === 'tables' && (read === 'anyone' || read === 'signed-in'));
}

/** The text from a pasted error, or an empty string if the request did not carry one. */
async function readBody(req: http.IncomingMessage): Promise<string> {
  const parsed = (await readJson(req) ?? {}) as { trace?: unknown };
  return typeof parsed.trace === 'string' ? parsed.trace : '';
}

/** Reads a small JSON request without letting a browser buffer an unlimited body. */
async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('That request was too large.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new Error('That request body was not JSON.');
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}
