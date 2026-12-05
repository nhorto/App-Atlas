/**
 * @fileoverview Finds where the app reads settings from its environment, including
 * settings Cloudflare Workers pass to a handler.
 */
import { Node, SyntaxKind } from 'ts-morph';
import { dottedName, literalString, objectProp } from './ast.js';
import type { BoundaryDetector, DetectorContext } from './types.js';
import { isWorker, type WorkerSignal } from '../wrangler.js';

const ENV_OBJECTS = new Set(['process.env', 'import.meta.env']);
const VALID_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const WORKER_NAME = /^[A-Z_][A-Z0-9_]*$/;

/** Finds the Worker whose entry or nearest config directory owns this source file. */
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

/** Reads a named property of the Worker environment, including a quoted bracket key. */
export function workerEnvAccess(node: Node | undefined): { name: string; context: boolean } | null {
  if (!node || (!Node.isPropertyAccessExpression(node) && !Node.isElementAccessExpression(node))) return null;
  const receiver = node.getExpression().getText();
  const context = /^[A-Za-z_$][\w$]*\.env$/.test(receiver) && !ENV_OBJECTS.has(receiver)
    && receiver !== 'Deno.env' && receiver !== 'Bun.env';
  if (receiver !== 'env' && !context) return null;
  const name = Node.isPropertyAccessExpression(node) ? node.getName() : literalString(node.getArgumentExpression());
  return name ? { name, context } : null;
}

/** Provides the Wrangler or local example file documenting this Worker setting. */
export function workerEnvDoc(worker: WorkerSignal, name: string): string | null {
  if (worker.vars.includes(name) || worker.secrets.includes(name)) return worker.configPath;
  return worker.examples.find((example) => example.names.includes(name))?.path ?? null;
}

/** Collects application settings at the lines where code reads them. */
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
