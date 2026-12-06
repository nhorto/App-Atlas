/** @fileoverview Finds the Hono app behind a registration and reads its address without running the app. */
import { Node, SyntaxKind, VariableDeclarationKind } from 'ts-morph';
import type { CallExpression } from 'ts-morph';
import { exactConstantString, objectBehind, objectProp } from './ast.js';
import { relPosix } from '../../util/paths.js';

const OPENAPI = '@hono/zod-openapi';
const HONO_CONSTRUCTORS = new Set(['hono', 'hono/tiny', 'hono/quick']);
const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'CONNECT', 'TRACE']);
const FLUENT = new Set(['route', 'use', 'on', 'all', 'openapi', 'doc', 'doc31', 'onError', 'notFound']);

/** One Hono route table, including the prefix selected by the expression used to register on it. */
export interface HonoRouter {
  origin: Node;
  prefix: string | null;
  openapi: boolean;
  /** A constructor with no routes added by the expression that produced it. */
  fresh: boolean;
}

/** The call's position on a route table, used to tell whether a step runs before the handler. */
export interface HonoRegistration {
  router: string;
  offset: number;
  scope: number;
  conditional?: boolean;
}

/** One app copied into another by Hono's `.route()`, with the address the parent adds. */
export interface HonoMount {
  type: 'hono-mount';
  path: string;
  at: HonoRegistration;
  child: string;
  prefix: string | null;
}

/** Removes parentheses and type annotations that do not change a Hono expression at runtime. */
export function unwrapHonoExpression(node: Node): Node {
  while (Node.isParenthesizedExpression(node) || Node.isAsExpression(node) ||
    Node.isSatisfiesExpression(node) || Node.isNonNullExpression(node)) node = node.getExpression();
  return node;
}

function importOf(node: Node): { module: string; name: string } | undefined {
  if (Node.isIdentifier(node)) {
    const decl = node.getSymbol()?.getDeclarations()[0];
    if (decl && Node.isImportSpecifier(decl) && !decl.isTypeOnly() && !decl.getImportDeclaration().isTypeOnly()) {
      return { module: decl.getImportDeclaration().getModuleSpecifierValue(), name: decl.getName() };
    }
  }
  if (Node.isPropertyAccessExpression(node)) {
    const decl = node.getExpression().getSymbol()?.getDeclarations()[0];
    const imported = decl && Node.isNamespaceImport(decl) ? decl.getFirstAncestorByKind(SyntaxKind.ImportDeclaration) : undefined;
    if (imported && !imported.isTypeOnly()) {
      return { module: imported.getModuleSpecifierValue(), name: node.getName() };
    }
  }
  return undefined;
}

/** Follows an immutable name to its value, including the other side of an import. */
export function honoInitializer(node: Node): Node | undefined {
  if (!Node.isIdentifier(node) && !Node.isPropertyAccessExpression(node)) return;
  const name = Node.isPropertyAccessExpression(node) ? node.getNameNode() : node;
  for (const decl of name.getDefinitionNodes()) {
    if (Node.isVariableDeclaration(decl) && decl.getVariableStatement()?.getDeclarationKind() === VariableDeclarationKind.Const) {
      return decl.getInitializer();
    }
    if (Node.isExportAssignment(decl) && !decl.isExportEquals()) return decl.getExpression();
  }
}

function returnedBy(callee: Node): { value: Node; onlyReturn: boolean } | undefined {
  const target = unwrapHonoExpression(callee);
  if (!Node.isIdentifier(target) && !Node.isPropertyAccessExpression(target)) return;
  const name = Node.isPropertyAccessExpression(target) ? target.getNameNode() : target;
  const fn = name.getDefinitionNodes().find(Node.isFunctionDeclaration) ?? honoInitializer(target);
  if (!fn || !(Node.isFunctionDeclaration(fn) || Node.isArrowFunction(fn) || Node.isFunctionExpression(fn))) return;
  const body = fn.getBody();
  if (!body) return;
  if (!Node.isBlock(body)) return { value: body, onlyReturn: true };
  const statements = body.getStatements();
  const last = statements.at(-1);
  if (!last || !Node.isReturnStatement(last)) return;
  const returns = body.getDescendantsOfKind(SyntaxKind.ReturnStatement)
    .filter((ret) => ret.getFirstAncestor(Node.isFunctionLikeDeclaration) === fn);
  const value = last.getExpression();
  if (value && returns.length === 1) return { value, onlyReturn: statements.length === 1 };
}

/** Joins Hono path pieces, including the slashless address of a mounted sub-app's root. */
export function joinHonoPath(prefix: string, route: string): string {
  if (!prefix || prefix === '/') return route.startsWith('/') ? route : `/${route}`;
  const left = prefix.replace(/\/$/, '');
  return route === '/' ? prefix : `${left}${route.startsWith('/') ? '' : '/'}${route}`;
}

/**
 * Resolves a Hono receiver through constants, imports, fluent calls and simple factories.
 * Both arms of a conditional can stand for the same router when they return the same
 * factory's route table. A function returning different apps needs more runtime evidence.
 */
export function honoRouter(expression: Node | undefined, seen = new Set<Node>()): HonoRouter | undefined {
  if (!expression) return;
  const node = unwrapHonoExpression(expression);
  if (seen.size >= 32 || seen.has(node)) return;
  seen.add(node);
  try {
    if (Node.isNewExpression(node)) {
      const imported = importOf(unwrapHonoExpression(node.getExpression()));
      if (imported?.module === OPENAPI && imported.name === 'OpenAPIHono') return { origin: node, prefix: '', openapi: true, fresh: true };
      if (imported?.name === 'Hono' && HONO_CONSTRUCTORS.has(imported.module)) return { origin: node, prefix: '', openapi: false, fresh: true };
    }
    if (Node.isCallExpression(node)) {
      const callee = node.getExpression();
      if (Node.isPropertyAccessExpression(callee)) {
        const method = callee.getName();
        if (method === 'basePath') {
          const router = honoRouter(callee.getExpression(), seen);
          if (!router) return;
          const prefix = exactConstantString(node.getArguments()[0]);
          return { ...router, prefix: prefix === null || router.prefix === null ? null : joinHonoPath(router.prefix, prefix) };
        }
        if (FLUENT.has(method) || HTTP_METHODS.has(method.toUpperCase())) {
          const router = honoRouter(callee.getExpression(), seen);
          if (router) return { ...router, fresh: false };
        }
      }
      const returns = returnedBy(callee);
      const router = honoRouter(returns?.value, seen);
      if (!router) return;
      // A factory that only constructs an empty app gives each caller its own table.
      // A factory that registers routes already has a table with evidence in its body.
      const value = returns && unwrapHonoExpression(returns.value);
      const local = value && (router.origin === value || router.origin.getAncestors().includes(value));
      return returns?.onlyReturn && local && router.fresh ? { ...router, origin: node } : router;
    }
    if (Node.isConditionalExpression(node)) {
      const yes = honoRouter(node.getWhenTrue(), seen);
      const no = honoRouter(node.getWhenFalse(), seen);
      return yes && no && yes.origin === no.origin && yes.prefix === no.prefix ? yes : undefined;
    }
    return honoRouter(honoInitializer(node), seen);
  } finally {
    seen.delete(node);
  }
}

/** Resolves a registered OpenAPI description through `const`s and imports to the real `createRoute` call. */
export function honoOpenApiRoute(expression: Node | undefined): { method: string; path: string; middleware: Node[] } | undefined {
  let config = expression;
  for (let hop = 0; config && hop < 10; hop++) {
    const node = unwrapHonoExpression(config);
    if (Node.isCallExpression(node)) {
      const imported = importOf(node.getExpression());
      if (imported?.module !== OPENAPI || imported.name !== 'createRoute') return;
      const arg = node.getArguments()[0];
      const object = arg && objectBehind(arg, 0);
      if (!object || object.getProperties().some(Node.isSpreadAssignment)) return;
      const method = exactConstantString(objectProp(object, 'method'))?.toUpperCase();
      const route = exactConstantString(objectProp(object, 'path'));
      if (!method || !HTTP_METHODS.has(method) || !route?.startsWith('/')) return;
      const middleware = objectProp(object, 'middleware');
      return {
        method,
        path: route.replace(/\{([^/{}]+)\}/g, ':$1'),
        middleware: !middleware ? [] : Node.isArrayLiteralExpression(middleware) ? middleware.getElements() : [middleware],
      };
    }
    config = honoInitializer(node);
  }
}

/** Identifies where a call changes a Hono route table. The inner call of a chain runs first. */
export function honoRegistration(call: CallExpression, router: HonoRouter, root: string): HonoRegistration {
  const conditional = call.getFirstAncestor((node) =>
    Node.isIfStatement(node) || Node.isConditionalExpression(node) || Node.isSwitchStatement(node) ||
    Node.isForStatement(node) || Node.isForInStatement(node) || Node.isForOfStatement(node) ||
    Node.isWhileStatement(node) || Node.isDoStatement(node) || Node.isCatchClause(node) ||
    (Node.isBinaryExpression(node) && [SyntaxKind.AmpersandAmpersandToken, SyntaxKind.BarBarToken, SyntaxKind.QuestionQuestionToken]
      .includes(node.getOperatorToken().getKind())));
  return {
    router: honoRouterKey(router, root),
    offset: call.getEnd(),
    scope: call.getFirstAncestor(Node.isFunctionLikeDeclaration)?.getStart() ?? 0,
    ...(conditional ? { conditional: true } : {}),
  };
}

/** Each source constructor identifies one route table even when the app is named or returned elsewhere. */
export function honoRouterKey(router: HonoRouter, root: string): string {
  return `${relPosix(root, router.origin.getSourceFile().getFilePath())}:${router.origin.getStart()}`;
}
