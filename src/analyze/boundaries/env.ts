/**
 * @fileoverview Environment and configuration reads: every setting the app takes from
 * outside its code, including the ones Cloudflare hands a Worker.
 *
 * Every `process.env.X` is a value coming in from outside the code, and SPEC.md 6.6
 * asks for the full enumerable inventory: what you read, where you read it, and
 * whether you documented it in `.env.example`. That last comparison is the one that
 * catches the classic "works on my machine, missing in production" failure.
 *
 * A Cloudflare Worker has no `process.env`. Its settings arrive as an `env` object
 * passed to the handler — `env.RESEND_API_KEY`, or `c.env.RESEND_API_KEY` in Hono —
 * mixed in with its databases and queues, which arrive the same way. So for a Worker
 * this also has to tell a setting from a resource (`env.DB` is a database, not a
 * setting), and look for documentation where Workers keep it: the Wrangler file's
 * `vars`, the secret names in its comments, and `.dev.vars.example`.
 */
import { Node, SyntaxKind } from 'ts-morph';
import { dottedName, literalString, objectProp } from './ast.js';
import type { BoundaryDetector, DetectorContext } from './types.js';
import { isWorker, type WorkerSignal } from '../wrangler.js';

const ENV_OBJECTS = new Set(['process.env', 'import.meta.env']);
const VALID_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The shape of a Worker setting name: capitals and underscores. `something.env.x` is
 * too common a spelling to trust on its own, so an undocumented read counts as a
 * setting only when its name looks like one.
 */
const WORKER_NAME = /^[A-Z_][A-Z0-9_]*$/;

/**
 * Which Worker a source file belongs to: the Worker whose entry script it is, or else
 * the Worker whose Wrangler file sits in the nearest folder above it.
 *
 * Used whenever a file reads `env.SOMETHING`, because what `SOMETHING` is — a setting,
 * a database, a queue — is written in that Worker's config and nowhere else. In a repo
 * with several Workers, the nearest config wins, so `workers/api/src/db.ts` is read
 * against `workers/api/wrangler.toml` and not against a different Worker at the root.
 * Returns nothing for a file that is not under any Worker.
 */
export function workerForFile(workers: WorkerSignal[], file: string): WorkerSignal | undefined {
  let closest: WorkerSignal | undefined;
  let depth = -1;
  for (const worker of workers) {
    if (!isWorker(worker)) continue;
    if (worker.entry === file) return worker;
    const folder = worker.configPath.slice(0, worker.configPath.lastIndexOf('/') + 1);
    if (folder.length > depth && file.startsWith(folder)) {
      closest = worker;
      depth = folder.length;
    }
  }
  return closest;
}

/**
 * If this piece of code reads a named value off a Worker's environment — `env.DB`,
 * `c.env.API_KEY`, `env["API_KEY"]` — returns the name, and whether it was reached
 * through a handler's context (`c.env`) rather than a bare `env`.
 *
 * Shared by the settings, data-store and outside-service readers, so all three agree
 * on what counts as a Worker read. `process.env`, `import.meta.env`, `Deno.env` and
 * `Bun.env` are deliberately not Worker environments, and return nothing here; the
 * settings reader handles the first two on its own.
 */
export function workerEnvAccess(node: Node | undefined): { name: string; context: boolean } | null {
  if (!node || (!Node.isPropertyAccessExpression(node) && !Node.isElementAccessExpression(node))) return null;
  const receiver = node.getExpression().getText();
  const context = /^[A-Za-z_$][\w$]*\.env$/.test(receiver) && !ENV_OBJECTS.has(receiver)
    && receiver !== 'Deno.env' && receiver !== 'Bun.env';
  if (receiver !== 'env' && !context) return null;
  const name = Node.isPropertyAccessExpression(node) ? node.getName() : literalString(node.getArgumentExpression());
  return name ? { name, context } : null;
}

/**
 * Where a Worker setting is documented, or null when nowhere is.
 *
 * A name in the Wrangler file's `vars`, or among the secrets its comments list, is
 * documented by the Wrangler file itself; otherwise the first example settings file
 * beside it that names it. This is the Worker version of the `.env.example` check —
 * the file that says a deploy needs this setting, so a missing one is not a surprise.
 */
export function workerEnvDoc(worker: WorkerSignal, name: string): string | null {
  if (worker.vars.includes(name) || worker.secrets.includes(name)) return worker.configPath;
  return worker.examples.find((example) => example.names.includes(name))?.path ?? null;
}

/**
 * Collects every setting the app reads, at the line where it reads it.
 *
 * Runs on every file. `process.env.X`, `import.meta.env.X`, destructuring from either,
 * and configuration-file reads are always settings. A Worker `env.X` read is a setting
 * only when it is not one of the Worker's declared resources and is not being assigned
 * to, and then only when it is documented, or has a setting-shaped name and is read
 * either through a Hono-style `c.env` or, inside a Worker's folder, through a
 * handler's environment or under a name `.env.example` lists. A local variable that
 * happens to be called `env` does not fill the list with false names.
 */
export const envDetector: BoundaryDetector = {
  id: 'env',
  enabled: () => true,
  visit(node, ctx) {
    if (Node.isPropertyAccessExpression(node) || Node.isElementAccessExpression(node)) {
      if (ENV_OBJECTS.has(node.getExpression().getText())) {
        const name = Node.isPropertyAccessExpression(node) ? node.getName() : literalString(node.getArgumentExpression());
        if (name) emit(name, node, ctx);
      } else {
        const access = workerEnvAccess(node);
        if (!access) return;
        const parent = node.getParent();
        if (Node.isBinaryExpression(parent) && parent.getLeft() === node &&
            parent.getOperatorToken().getKind() === SyntaxKind.EqualsToken) return;
        const worker = workerForFile(ctx.signals.workers, ctx.ref.relPath);
        if (worker?.bindings.some((binding) => binding.name === access.name)) return;
        const documented = worker && workerEnvDoc(worker, access.name);
        const example = ctx.signals.envExample.has(access.name);
        const honoContext = /^(c|ctx|context)\.env$/.test(node.getExpression().getText());
        if (documented || ((honoContext || (worker && (access.context || example))) && WORKER_NAME.test(access.name))) {
          emit(access.name, node, ctx, true);
        }
      }
      return;
    }

    // `const { STRIPE_KEY, DATABASE_URL } = process.env`
    if (Node.isVariableDeclaration(node)) {
      const init = node.getInitializer();
      const name = node.getNameNode();
      if (!init || !Node.isObjectBindingPattern(name)) return;
      if (!ENV_OBJECTS.has(init.getText())) return;
      for (const element of name.getElements()) {
        emit(element.getPropertyNameNode()?.getText() ?? element.getName(), element, ctx);
      }
      return;
    }

    if (Node.isCallExpression(node)) {
      const dotted = dottedName(node.getExpression());
      if (!dotted) return;

      // Deno and Bun read the environment through a function.
      if (dotted === 'Deno.env.get' || dotted === 'Bun.env.get') {
        const name = literalString(node.getArguments()[0]);
        if (name) emit(name, node, ctx);
        return;
      }

      // A typed env schema (`@t3-oss/env-*`, envalid) declares the whole set at once,
      // which is the best possible source: it is the author's own list.
      if (dotted === 'createEnv' || dotted === 'cleanEnv') {
        const config = node.getArguments()[dotted === 'cleanEnv' ? 1 : 0];
        for (const group of ['server', 'client', 'shared']) {
          collectKeys(objectProp(config, group), node, ctx);
        }
        if (dotted === 'cleanEnv') collectKeys(config, node, ctx);
      }
    }
  },
};

function collectKeys(obj: Node | undefined, at: Node, ctx: DetectorContext): void {
  if (!obj || !Node.isObjectLiteralExpression(obj)) return;
  for (const prop of obj.getProperties()) {
    if (Node.isPropertyAssignment(prop) || Node.isShorthandPropertyAssignment(prop)) {
      emit(prop.getName().replace(/^['"]|['"]$/g, ''), at, ctx);
    }
  }
}

function emit(name: string, at: Node, ctx: DetectorContext, worker = false): void {
  if (!VALID_NAME.test(name)) return;
  ctx.emit({ type: 'env', name, ...(worker ? { worker } : {}), site: ctx.site(at, worker ? at.getText() : name) });
}
