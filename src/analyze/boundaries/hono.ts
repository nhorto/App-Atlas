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
  /** The app created inside the factory, whose registrations each call starts with. */
  template?: Node;
}

/** The call's position on a route table, used to tell whether a step runs before the handler. */
export interface HonoRegistration {
  router: string;
  offset: number;
  scope: number;
  conditional?: boolean;
  /** The app was made inside a function and needs a known caller or mount. */
  local?: boolean;
}

/** A factory call creates its own app, with the registrations from one local allocation. */
export interface HonoFactoryCall {
  type: 'hono-factory-call';
  path: string;
  at: HonoRegistration;
  template: { router: string; path: string; scope: number };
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

function functionScope(node: Node): Node | undefined {
  return node.getFirstAncestor((ancestor) =>
    Node.isFunctionLikeDeclaration(ancestor) || Node.isFunctionExpression(ancestor));
}

function returnedBy(callee: Node): { value: Node; owner: Node } | undefined {
  const target = unwrapHonoExpression(callee);
  if (!Node.isIdentifier(target) && !Node.isPropertyAccessExpression(target)) return;
  const name = Node.isPropertyAccessExpression(target) ? target.getNameNode() : target;
  const fn = name.getDefinitionNodes().find(Node.isFunctionDeclaration) ?? honoInitializer(target);
  if (!fn || !(Node.isFunctionDeclaration(fn) || Node.isArrowFunction(fn) || Node.isFunctionExpression(fn))) return;
  const body = fn.getBody();
  if (!body || fn.isAsync() || (Node.isArrowFunction(fn) ? false : fn.isGenerator())) return;
  if (!Node.isBlock(body)) return { value: body, owner: fn };
  const statements = body.getStatements();
  const last = statements.at(-1);
  if (!last || !Node.isReturnStatement(last)) return;
  const returns = body.getDescendantsOfKind(SyntaxKind.ReturnStatement)
    .filter((ret) => functionScope(ret) === fn);
  const value = last.getExpression();
  if (value && returns.length === 1) return { value, owner: fn };
}

function factoryRouter(call: CallExpression, seen: Set<Node>): HonoRouter | undefined {
  if (call.hasQuestionDotToken()) return;
  const returns = returnedBy(call.getExpression());
  if (!returns) return;
  const router = honoRouter(returns.value, seen);
  if (!router) return;
  const owner = functionScope(router.origin);
  return owner === returns.owner ? { ...router, origin: call, template: router.origin } : router;
}

/** Joins Hono path pieces, including the slashless address of a mounted sub-app's root. */
export function joinHonoPath(prefix: string, route: string): string {
  if (!prefix || prefix === '/') return route.startsWith('/') ? route : `/${route}`;
  const left = prefix.replace(/\/$/, '');
  return route === '/' ? prefix : `${left}${route.startsWith('/') ? '' : '/'}${route}`;
}

/**
 * Resolves a Hono receiver through constants, imports, fluent calls and factories that
 * return one known app. A call gets its own table when the app is made in that factory.
 */
export function honoRouter(expression: Node | undefined, seen = new Set<Node>()): HonoRouter | undefined {
  if (!expression) return;
  const node = unwrapHonoExpression(expression);
  if (seen.size >= 32 || seen.has(node)) return;
  seen.add(node);
  try {
    if (Node.isNewExpression(node)) {
      const imported = importOf(unwrapHonoExpression(node.getExpression()));
      if (imported?.module === OPENAPI && imported.name === 'OpenAPIHono') return { origin: node, prefix: '', openapi: true };
      if (imported?.name === 'Hono' && HONO_CONSTRUCTORS.has(imported.module)) return { origin: node, prefix: '', openapi: false };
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
          if (router) return router;
        }
      }
      return factoryRouter(node, seen);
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

/** Lists the possible apps at a mount when every arm of a conditional names a known app. */
export function honoMountTargets(expression: Node | undefined, remaining = 8): HonoRouter[] {
  if (!expression || remaining <= 0) return [];
  const router = honoRouter(expression);
  if (router) return [router];
  const node = unwrapHonoExpression(expression);
  if (!Node.isConditionalExpression(node)) return honoMountTargets(honoInitializer(node), remaining - 1);
  const yes = honoMountTargets(node.getWhenTrue(), remaining - 1);
  const no = honoMountTargets(node.getWhenFalse(), remaining - 1);
  if (!yes.length || !no.length) return [];
  return [...new Map([...yes, ...no].map((target) => [target.origin, target])).values()];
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
    scope: functionScope(call)?.getStart() ?? 0,
    ...(conditional ? { conditional: true } : {}),
    ...(functionScope(router.origin) ? { local: true } : {}),
  };
}

/** Records a factory call and the app it creates, even when it has no later registrations. */
export function honoFactoryCall(call: CallExpression, root: string): HonoFactoryCall | undefined {
  const router = factoryRouter(call, new Set([call]));
  const origin = router?.template;
  if (!router || !origin || router.origin !== call) return;
  return {
    type: 'hono-factory-call',
    path: relPosix(root, call.getSourceFile().getFilePath()),
    at: honoRegistration(call, router, root),
    template: {
      router: allocationKey(origin, root),
      path: relPosix(root, origin.getSourceFile().getFilePath()),
      scope: functionScope(origin)!.getStart(),
    },
  };
}

function allocationKey(origin: Node, root: string): string {
  return `${relPosix(root, origin.getSourceFile().getFilePath())}:${origin.getStart()}`;
}

/** Identifies the app by where it was made, using the call site for a fresh app from a factory. */
export function honoRouterKey(router: HonoRouter, root: string): string {
  return allocationKey(router.origin, root);
}
