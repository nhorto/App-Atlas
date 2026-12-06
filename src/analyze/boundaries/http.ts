/**
 * @fileoverview HTTP doors: routes, pages, server actions and procedures.
 *
 * Three detectors, because three genuinely different conventions exist:
 *   - Next.js decides routes from the *file system*, so it is a path problem.
 *   - Express, Fastify, Hono and Koa declare routes with a *call*, so it is a syntax
 *     problem.
 *   - NestJS and tRPC declare them with decorators and builder chains.
 *
 * All three converge on the same finding, so a project mixing them still gets one
 * honest list of every way in.
 */
import { readSupabaseFunction } from './supabase-function.js';
import { Node, SyntaxKind } from 'ts-morph';
import type {
  ArrowFunction,
  BinaryExpression,
  CallExpression,
  ClassDeclaration,
  FunctionDeclaration,
  FunctionExpression,
  PropertyAccessExpression,
  SourceFile,
  VariableDeclaration,
} from 'ts-morph';
import type { GuardInfo, HandlerFacts } from '../../model/types.js';
import {
  argAt,
  dottedName,
  exactConstantString,
  hasDirective,
  isRouterCallee,
  literalString,
  looksLikeRouter as isRouter,
  objectProp,
  permitsEverything,
  stringArray,
} from './ast.js';
import { unreadHead } from './address.js';
import { guardAt, guardFromName } from './auth.js';
import { nextIdentityRefusal, redirectOnlyAction } from './next-auth.js';
import { nextMetadataAddress, nextMetadataDoor } from './next-metadata.js';
import { inlineFunction, pinnedHandler } from './handlers.js';
import { readHandler, routeLimits } from './handlerfacts.js';
import { honoFactoryCall, honoMountTargets, honoOpenApiRoute, honoRegistration, honoRouter, honoRouterKey, joinHonoPath } from './hono.js';
import { honoDispatchAddresses } from './hono-dispatch.js';
import { declarationStops, handlerFunction, middlewareFunction, middlewareStop, routeStops, stopAtTop, stopGuard } from './stops.js';
import type {
  ArgPosition,
  BoundaryDetector,
  DetectorContext,
  EndpointFinding,
  RouteHelperFinding,
} from './types.js';

/** The three ways a route helper gets written down. */
type FunctionLike = FunctionDeclaration | FunctionExpression | ArrowFunction;

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const ROUTER_METHODS = new Set([...HTTP_METHODS.map((m) => m.toLowerCase()), 'all']);

// ---------------------------------------------------------------------------
// Next.js — the file system is the router
// ---------------------------------------------------------------------------

/** Finds Next.js doors at their reserved route files and exported server actions. */
export const nextRoutesDetector: BoundaryDetector = {
  id: 'next-routes',
  enabled: (ctx) => Boolean(ctx.signals.nextAppDir || ctx.signals.nextPagesDir),
  fileScan(ctx) {
    const { relPath } = ctx.ref;
    const appDir = ctx.signals.nextAppDir;
    const pagesDir = ctx.signals.nextPagesDir;

    if (appDir && isUnder(relPath, appDir)) {
      const rest = relPath.slice(appDir.length + 1);
      const base = fileBase(rest);
      if (base === 'route') return appRouteHandlers(ctx, rest);
      if (base === 'page') return appPage(ctx, rest);
      const address = nextMetadataAddress(rest);
      if (address) {
        const variant = address === '/sitemap.xml' ? 'generateSitemaps' : 'generateImageMetadata';
        if (ctx.sf.getExportedDeclarations().has(variant)) return;
        const local = defaultExport(ctx.sf);
        const reExport = ctx.sf.getExportDeclarations().find((decl) => decl.getNamedExports().some((name) =>
          (name.getAliasNode()?.getText() ?? name.getName()) === 'default'));
        const component = local ?? (reExport ? ctx.sf.getExportedDeclarations().get('default')?.[0] : undefined);
        if (component && !component.getSourceFile().isDeclarationFile()) {
          const { guards } = nextHandlerStops(component, ctx);
          const handlerId = ctx.enclosing(component);
          const metadata = nextMetadataDoor(address, ctx.site(local ?? reExport ?? ctx.sf, address), guards, 'function', handlerId);
          if (handlerId === ctx.fileId && reExport && !local) metadata.handlerUnlinked = true;
          ctx.emit(metadata);
          return;
        }
      }
    }

    if (pagesDir && isUnder(relPath, pagesDir)) {
      return pagesRouterFile(ctx, relPath.slice(pagesDir.length + 1));
    }

    // Server actions can live anywhere, not only under `app/`.
    serverActions(ctx);
  },
};

/** `app/api/users/[id]/route.ts` exporting GET and POST is two doors, not one. */
function appRouteHandlers(ctx: DetectorContext, rest: string): void {
  const route = appRoutePath(rest);
  const exported = exportedDeclarations(ctx.sf);
  let found = false;

  for (const method of HTTP_METHODS) {
    const decl = exported.get(method);
    if (!decl) continue;
    found = true;
    // The stop-the-caller rule on the handler's own top: `if (!session) return 401`.
    const stops = nextHandlerStops(decl, ctx);
    ctx.emit({
      type: 'endpoint',
      endpointKind: 'http-route',
      key: `${method} ${route}`,
      name: `${method} ${route}`,
      method,
      route,
      framework: 'Next.js',
      writes: WRITE_METHODS.has(method),
      guards: stops.guards,
      firstCalls: stops.firstCalls,
      ...(stops.notRefusing ? { firstCallsNotRefusing: stops.notRefusing } : {}),
      site: ctx.site(decl, `${method} ${route}`),
      // Attribute the door to the handler itself, so an `auth()` call inside it is an
      // exact match rather than a same-file guess.
      handlerId: ctx.enclosing(decl),
    });
  }

  // A route file with no recognised export is still worth reporting — silence would
  // read as "no route here", which is worse than an unlabelled one.
  if (!found) {
    ctx.emit({
      type: 'endpoint',
      endpointKind: 'http-route',
      key: `ANY ${route}`,
      name: `ANY ${route}`,
      method: 'ANY',
      route,
      framework: 'Next.js',
      writes: false,
      guards: [],
      site: ctx.site(ctx.sf, route),
      handlerId: ctx.fileId,
    });
  }
}

/** A page is a door too — it is how a person arrives, and it can be left unprotected. */
function appPage(ctx: DetectorContext, rest: string): void {
  const route = appRoutePath(rest);
  const component = defaultExport(ctx.sf);
  // A page refuses by redirecting to sign-in (or `notFound()`) when nobody is signed in.
  // Reading the session and rendering anyway is not that, and earns nothing here.
  const stops = component ? nextHandlerStops(component, ctx) : { guards: [], firstCalls: [], notRefusing: undefined };
  ctx.emit({
    type: 'endpoint',
    endpointKind: 'http-route',
    key: `PAGE ${route}`,
    name: route,
    method: 'PAGE',
    route,
    framework: 'Next.js',
    writes: false,
    guards: stops.guards,
    firstCalls: stops.firstCalls,
    ...(stops.notRefusing ? { firstCallsNotRefusing: stops.notRefusing } : {}),
    site: ctx.site(component ?? ctx.sf, route),
    // The page component is the handler, so an `auth()` call in its body is an exact
    // match rather than a same-file guess.
    handlerId: component ? ctx.enclosing(component) : ctx.fileId,
  });
  serverActions(ctx);
}

function nextHandlerStops(decl: Node, ctx: DetectorContext): ReturnType<typeof declarationStops> {
  const refusal = nextIdentityRefusal(decl, ctx);
  const stops = declarationStops(decl, ctx);
  if (!refusal) return stops;
  if (refusal.basis === 'refusal') return { ...stops, guards: [refusal] };
  const rejected = stops.guards.filter((guard) =>
    guard.refusal?.path === refusal.refusal?.path && guard.refusal?.line === refusal.refusal?.line);
  return {
    ...stops,
    guards: [...stops.guards.filter((guard) => !rejected.includes(guard)), refusal],
    notRefusing: [...(stops.notRefusing ?? []), ...rejected.map((guard) => guard.name)],
  };
}

function pagesRouterFile(ctx: DetectorContext, rest: string): void {
  const base = fileBase(rest);
  if (base.startsWith('_') || base === 'middleware') return;

  const route = pagesRoutePath(rest);
  const isApi = route === '/api' || route.startsWith('/api/');
  ctx.emit({
    type: 'endpoint',
    endpointKind: 'http-route',
    key: `${isApi ? 'ANY' : 'PAGE'} ${route}`,
    name: isApi ? `ANY ${route}` : route,
    method: isApi ? 'ANY' : 'PAGE',
    route,
    framework: 'Next.js',
    // A pages/api handler switches on req.method, so assume it can write.
    writes: isApi,
    guards: [],
    site: ctx.site(ctx.sf, route),
    handlerId: ctx.fileId,
  });
}

/**
 * Server actions are the quietest door in a Next.js app: an exported async function
 * that any browser can invoke. Worth surfacing precisely because they do not look
 * like an endpoint. Read their own missing-sign-in branch before following their
 * references, so a session lookup linked from elsewhere cannot stand in for a refusal.
 */
function serverActions(ctx: DetectorContext): void {
  const fileLevel = fileHasDirective(ctx.sf, 'use server');

  for (const fn of ctx.sf.getFunctions()) {
    if (!fn.isExported() && !fn.isDefaultExport()) continue;
    if (!fileLevel && !hasDirective(fn, 'use server')) continue;
    const name = fn.getName() ?? 'default';
    const refusal = nextIdentityRefusal(fn, ctx);
    const redirect = redirectOnlyAction(fn);
    ctx.emit({
      type: 'endpoint',
      endpointKind: 'server-action',
      key: `action ${ctx.ref.relPath}#${name}`,
      name,
      method: 'ACTION',
      route: null,
      framework: 'Next.js',
      writes: !redirect,
      ...(redirect ? { declaredPublic: true } : {}),
      guards: refusal ? [refusal] : [],
      site: redirect ? ctx.site(redirect) : ctx.site(fn, `${name}()`),
      handlerId: ctx.enclosing(fn),
    });
  }

  for (const decl of ctx.sf.getVariableDeclarations()) {
    const init = decl.getInitializer();
    if (!init || !(Node.isArrowFunction(init) || Node.isFunctionExpression(init))) continue;
    if (!decl.getVariableStatement()?.isExported()) continue;
    if (!fileLevel && !hasDirective(init, 'use server')) continue;
    const refusal = nextIdentityRefusal(decl, ctx);
    const redirect = redirectOnlyAction(init);
    ctx.emit({
      type: 'endpoint',
      endpointKind: 'server-action',
      key: `action ${ctx.ref.relPath}#${decl.getName()}`,
      name: decl.getName(),
      method: 'ACTION',
      route: null,
      framework: 'Next.js',
      writes: !redirect,
      ...(redirect ? { declaredPublic: true } : {}),
      guards: refusal ? [refusal] : [],
      site: redirect ? ctx.site(redirect) : ctx.site(decl, `${decl.getName()}()`),
      handlerId: ctx.enclosing(decl),
    });
  }
}

// ---------------------------------------------------------------------------
// Expo Router — a native/web app whose file system is the router
// ---------------------------------------------------------------------------

/**
 * Expo Router (and the file-routes convention React Navigation borrowed from Next)
 * turns every file under `app/` into a screen a person can land on. These are doors
 * too — but doors into a *client*, not doors a stranger reaches over the network — so
 * they get their own `screen` kind and are kept out of the auth-coverage count. The
 * point is to answer "what are the ways into this app?" for a mobile app the same way
 * the route list answers it for a server, without crying wolf about missing auth on
 * two dozen screens.
 */
export const expoRoutesDetector: BoundaryDetector = {
  id: 'expo-routes',
  enabled: (ctx) => Boolean(ctx.signals.expoRouterDir),
  fileScan(ctx) {
    const dir = ctx.signals.expoRouterDir;
    const { relPath } = ctx.ref;
    if (!dir || !isUnder(relPath, dir)) return;

    const rest = relPath.slice(dir.length + 1);
    const base = fileBase(rest);
    // `_layout` wraps screens without being one; `+not-found`, `+html` and
    // `+native-intent` are framework hooks, not navigable routes.
    if (base.startsWith('_') || base.startsWith('+')) return;

    const route = expoRoutePath(rest);
    const component = defaultExport(ctx.sf);
    ctx.emit({
      type: 'endpoint',
      endpointKind: 'screen',
      key: `SCREEN ${route}`,
      name: route,
      method: 'SCREEN',
      route,
      framework: 'Expo Router',
      writes: false,
      guards: [],
      site: ctx.site(component ?? ctx.sf, route),
      // The screen component is the handler, so a redirect-if-signed-out guard in its
      // body is an exact match rather than a same-file guess.
      handlerId: component ? ctx.enclosing(component) : ctx.fileId,
    });
  },
};

// ---------------------------------------------------------------------------
// Express / Fastify / Hono / Koa / NestJS — the call is the router
// ---------------------------------------------------------------------------

const SERVER_PACKAGES: { pkg: string; name: string }[] = [
  { pkg: 'express', name: 'Express' },
  { pkg: 'fastify', name: 'Fastify' },
  { pkg: 'hono', name: 'Hono' },
  { pkg: '@hono/zod-openapi', name: 'Hono' },
  { pkg: 'koa', name: 'Koa' },
  { pkg: '@koa/router', name: 'Koa' },
  // The unscoped package, which is the one in the wild: outline is on `koa-router@7.4.0`
  // and reported `React · Vite` as its frameworks, because neither spelling above
  // matched. Without it `frameworkFor` fell through to `/express|Router/` and labelled a
  // Koa router Express — which is the label the slashless rule below turns on (#269).
  { pkg: 'koa-router', name: 'Koa' },
  { pkg: '@nestjs/common', name: 'NestJS' },
  { pkg: '@hapi/hapi', name: 'Hapi' },
];

export const nodeRoutesDetector: BoundaryDetector = {
  id: 'node-routes',
  enabled: (ctx) => serverFrameworks(ctx).length > 0,
  fileScan(ctx) {
    // Which variable in this file is a router, so a `use('/api', …)` elsewhere can find
    // it. Emitted from the constructor rather than the name: `router` is a convention,
    // `express.Router()` is a fact.
    for (const [name, local] of ctx.locals) {
      if (!isRouterCallee(local.callee)) continue;
      ctx.emit({
        type: 'router-build',
        routerName: local.callee,
        varName: name,
        path: ctx.ref.relPath,
        line: 1,
        hasPrefix: false,
        prefix: null,
        prefixName: null,
      });
    }
  },
  visit(node, ctx) {
    if (Node.isCallExpression(node)) {
      if (honoRouteCall(node, ctx)) return;
      if (serverFrameworks(ctx).includes('Hono')) {
        const instance = honoFactoryCall(node, ctx.project.root);
        if (instance) ctx.emit(instance);
      }
      routeCall(node, ctx);
      honoOnCall(node, ctx);
      fastifyRouteObject(node, ctx);
      restivusRoute(node, ctx);
      routerMount(node, ctx);
      routerHandoff(node, ctx);
      globalPrefix(node, ctx);
    } else if (Node.isClassDeclaration(node)) {
      nestController(node, ctx);
    } else if (Node.isBinaryExpression(node)) {
      mountMethod(node, ctx);
    } else if (Node.isVariableDeclaration(node)) {
      pathConstant(node, ctx);
    }
  },
};

/**
 * Route helpers, and the calls that might be to one (#229).
 *
 * Separate from `nodeRoutesDetector`, and ungated, because **the file that defines a
 * route helper is the file least likely to import the framework**. It takes the router
 * as a parameter — that is the entire point of the pattern — so it has no reason to
 * mention Express at all. NodeBB's `src/routes/helpers.js` carries 334 doors and its
 * imports are `winston`, `../middleware` and `../controllers/helpers`.
 *
 * Gating this on the framework import would therefore switch it off in exactly the case
 * it exists for, which is #230's lesson arriving from the other direction: the evidence
 * that a file registers routes is what the file *does*, not what it declares.
 *
 * The shape rule is strict enough to stand without the gate — see `routeHelper` — and
 * the merge throws away every call whose callee no file declared as a helper.
 */
export const routeHelperDetector: BoundaryDetector = {
  id: 'route-helpers',
  enabled: () => true,
  visit(node, ctx) {
    if (Node.isCallExpression(node)) {
      helperRouteCall(node, ctx);
    } else if (Node.isBinaryExpression(node)) {
      // `helpers.setupPageRoute = function (…) {…}`, which is how a CommonJS module
      // hangs a helper off its exports — NodeBB's three are all written this way.
      const assigned = node.getRight();
      const target = node.getLeft();
      if (
        node.getOperatorToken().getKind() === SyntaxKind.EqualsToken &&
        (Node.isFunctionExpression(assigned) || Node.isArrowFunction(assigned)) &&
        Node.isPropertyAccessExpression(target)
      ) {
        routeHelper(assigned, target.getName(), ctx);
      }
    } else if (Node.isFunctionDeclaration(node)) {
      const name = node.getName();
      if (name) routeHelper(node, name, ctx);
    } else if (Node.isVariableDeclaration(node)) {
      const initializer = node.getInitializer();
      const nameNode = node.getNameNode();
      if (
        Node.isIdentifier(nameNode) &&
        initializer &&
        (Node.isFunctionExpression(initializer) || Node.isArrowFunction(initializer))
      ) {
        routeHelper(initializer, nameNode.getText(), ctx);
      }
    }
  },
};

/**
 * `app.lazyUse = function (mountPath, fn) { app.use(mountPath, …) }` — a mount method an
 * app gave its own name (#204).
 *
 * The evidence is the body, never the name: the function hands its own first parameter
 * to `use` as the path, which is the whole of what "this is a mount" means. Ghost's seven
 * `lazyUse` calls carry every API mount in the repo, and a whitelist that simply grew to
 * include the word would mount whatever anybody else called `lazyUse`.
 */
function mountMethod(node: BinaryExpression, ctx: DetectorContext): void {
  if (node.getOperatorToken().getKind() !== SyntaxKind.EqualsToken) return;

  const target = node.getLeft();
  if (!Node.isPropertyAccessExpression(target)) return;
  const host = target.getExpression();
  if (!Node.isIdentifier(host) || !looksLikeRouter(host.getText(), ctx)) return;

  const fn = node.getRight();
  if (!Node.isFunctionExpression(fn) && !Node.isArrowFunction(fn)) return;
  const first = fn.getParameters()[0]?.getNameNode();
  if (!first || !Node.isIdentifier(first)) return;
  const pathParam = first.getText();

  // Somewhere inside, `<a router>.use(<that same parameter>, …)`. The receiver is not
  // required to be the same variable — a wrapper that forwards to a router it closes
  // over is the same fact — but it does have to be one.
  const forwards = fn.getDescendantsOfKind(SyntaxKind.CallExpression).some((call) => {
    const dotted = dottedName(call.getExpression());
    if (!dotted?.endsWith('.use')) return false;
    const receiver = dotted.slice(0, -'.use'.length);
    if (receiver.includes('.') || !looksLikeRouter(receiver, ctx)) return false;
    const arg = call.getArguments()[0];
    return Boolean(arg && Node.isIdentifier(arg) && arg.getText() === pathParam);
  });
  if (!forwards) return;

  ctx.emit({ type: 'mount-method', name: target.getName(), path: ctx.ref.relPath, line: node.getStartLineNumber() });
}

// ---------------------------------------------------------------------------
// Route helpers — route registration wearing the app's own name (#229)
// ---------------------------------------------------------------------------

/**
 * Where each of a function's own parameters lands in the argument list callers write.
 *
 * Three spellings, because a rest parameter is what you are left with once one of the
 * arguments in the middle is optional, and then the ones after it can only be reached
 * from the end:
 *
 *   function (router, name, controller)          — plain, counted from the front
 *   const [router, name] = args                  — destructured off a rest parameter
 *   const controller = args[args.length - 1]     — counted from the back
 *
 * NodeBB's three helpers need all three at once. A conditional (`args.length > 3 ? … : []`)
 * is deliberately not read: it resolves to a different argument depending on how the
 * caller wrote the call, and a position that is only sometimes right is not a position.
 */
function paramPositions(fn: FunctionLike): Map<string, ArgPosition> {
  const positions = new Map<string, ArgPosition>();
  const params = fn.getParameters();
  let restName: string | null = null;

  params.forEach((param, index) => {
    const nameNode = param.getNameNode();
    if (!Node.isIdentifier(nameNode)) return;
    if (param.isRestParameter()) restName = nameNode.getText();
    else positions.set(nameNode.getText(), { from: 'start', index });
  });

  if (!restName) return positions;

  const body = fn.getBody();
  if (!body) return positions;

  for (const declaration of body.getDescendantsOfKind(SyntaxKind.VariableDeclaration)) {
    const initializer = declaration.getInitializer();
    if (!initializer) continue;
    const nameNode = declaration.getNameNode();

    // `const [router, name] = args` — the front of the list, by position in the pattern.
    if (Node.isArrayBindingPattern(nameNode) && initializer.getText() === restName) {
      nameNode.getElements().forEach((element, index) => {
        if (!Node.isBindingElement(element)) return;
        const local = element.getNameNode();
        if (Node.isIdentifier(local)) positions.set(local.getText(), { from: 'start', index });
      });
      continue;
    }

    if (!Node.isIdentifier(nameNode) || !Node.isElementAccessExpression(initializer)) continue;
    if (initializer.getExpression().getText() !== restName) continue;
    const position = indexFromAccess(initializer.getArgumentExpression(), restName);
    if (position) positions.set(nameNode.getText(), position);
  }

  return positions;
}

/** `args[2]` and `args[args.length - 1]` — a position from either end of the list. */
function indexFromAccess(index: Node | undefined, restName: string): ArgPosition | null {
  if (!index) return null;
  if (Node.isNumericLiteral(index)) return { from: 'start', index: index.getLiteralValue() };
  if (!Node.isBinaryExpression(index)) return null;
  if (index.getOperatorToken().getKind() !== SyntaxKind.MinusToken) return null;
  if (index.getLeft().getText() !== `${restName}.length`) return null;
  const right = index.getRight();
  if (!Node.isNumericLiteral(right)) return null;
  // `args.length - 1` is the last argument, which is index 0 counted from the back.
  return { from: 'end', index: right.getLiteralValue() - 1 };
}

/**
 * `setupPageRoute(router, '/login', controller)` — a route registered on the caller's
 * behalf by a function this repo wrote itself (#229).
 *
 * The evidence is the body and never the name, exactly as for `mountMethod` above: the
 * function hands one of its own parameters to a route method as the path. NodeBB's three
 * helpers carry 334 doors against 41 written the plain way, so on that repo this rule is
 * the difference between a map of the application and a map of its leftovers.
 *
 * Two guards against reading an ordinary function as a route helper. The route call has
 * to take **at least two arguments** — a path and something to answer it — which is what
 * separates `router.get(name, controller)` from `cache.get(key)`, the shape that
 * otherwise matches word for word. And the whole detector only runs on a file where a
 * server framework is in play.
 */
function routeHelper(fn: FunctionLike, name: string, ctx: DetectorContext): void {
  const body = fn.getBody();
  if (!body) return;
  // A router and a path at the very least. Also the cheap way out of walking the body of
  // every function in the repo, now that this runs ungated.
  const positions = paramPositions(fn);
  if (positions.size < 2) return;

  let router: ArgPosition | null = null;
  let pathArg: ArgPosition | null = null;
  let verb: RouteHelperFinding['verb'] | null = null;
  let handler: ArgPosition | null = null;
  const templates: string[] = [];

  for (const call of body.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const callee = call.getExpression();
    let receiver: Node;
    let thisVerb: RouteHelperFinding['verb'];

    if (Node.isPropertyAccessExpression(callee)) {
      const method = callee.getName();
      if (!ROUTER_METHODS.has(method)) continue;
      receiver = callee.getExpression();
      thisVerb = { literal: method };
    } else if (Node.isElementAccessExpression(callee)) {
      // `router[verb](name, …)` — the method itself comes from an argument, which is how
      // one helper covers every verb. NodeBB's `setupApiRoute` is 204 of the 334.
      const argument = callee.getArgumentExpression();
      if (!argument || !Node.isIdentifier(argument)) continue;
      const at = positions.get(argument.getText());
      if (!at) continue;
      receiver = callee.getExpression();
      thisVerb = { at };
    } else continue;

    if (!Node.isIdentifier(receiver)) continue;
    const routerAt = positions.get(receiver.getText());
    if (!routerAt) continue;

    const args = call.getArguments();
    // A path and something to answer it. `cache.get(key)` stops here.
    if (args.length < 2) continue;

    const template = pathTemplate(args[0], positions);
    if (!template) continue;

    router = routerAt;
    pathArg = template.at;
    verb = thisVerb;
    templates.push(template.shape);
    handler ??= handlerPosition(args[args.length - 1], positions);
  }

  if (!router || !pathArg || !verb || templates.length === 0) return;

  ctx.emit({
    type: 'route-helper',
    name,
    router,
    pathArg,
    verb,
    handler,
    templates,
    path: ctx.ref.relPath,
    line: fn.getStartLineNumber(),
  });
}

/**
 * The path a route call is given, when it is built out of one of the enclosing
 * function's parameters.
 *
 * `name` is the plain case. `` `/api${name}` `` is the other one, and it matters: NodeBB
 * registers every page twice, once for the browser and once for the JSON the browser
 * fetches, so half of that application's addresses exist nowhere in the calling file.
 */
function pathTemplate(arg: Node | undefined, positions: Map<string, ArgPosition>): { at: ArgPosition; shape: string } | null {
  if (!arg) return null;
  if (Node.isIdentifier(arg)) {
    const at = positions.get(arg.getText());
    return at ? { at, shape: '{}' } : null;
  }
  if (!Node.isTemplateExpression(arg)) return null;
  const spans = arg.getTemplateSpans();
  if (spans.length !== 1) return null;
  const expression = spans[0].getExpression();
  if (!Node.isIdentifier(expression)) return null;
  const at = positions.get(expression.getText());
  if (!at) return null;
  // Anything after the interpolation would be a suffix on the address; none of the real
  // ones have that, and inventing it is how a door gets an address nobody serves it at.
  if (spans[0].getLiteral().getLiteralText() !== '') return null;
  return { at, shape: `${arg.getHead().getLiteralText()}{}` };
}

/** The handler, through the one wrapper a helper usually puts round it. */
function handlerPosition(arg: Node | undefined, positions: Map<string, ArgPosition>): ArgPosition | null {
  if (!arg) return null;
  if (Node.isIdentifier(arg)) return positions.get(arg.getText()) ?? null;
  // `helpers.tryRoute(controller)` — the real handler is inside the wrapper.
  if (Node.isCallExpression(arg)) {
    const inner = arg.getArguments()[0];
    if (inner && Node.isIdentifier(inner)) return positions.get(inner.getText()) ?? null;
  }
  return null;
}

/**
 * Any call carrying a `/…` string literal, kept in case the merge turns out to know the
 * callee as a route helper (#229).
 *
 * The same division of labour as `mount-method`: whether `setupPageRoute` registers
 * routes is a fact from another file, so the call travels and the merge decides. The
 * literal is a filter on noise rather than the check — a helper call with no readable
 * path would be an address nobody could print anyway.
 */
/**
 * The checks a *caller* hands a route helper, which are not the helper's own (#229).
 *
 * `helperRoutes` deliberately refuses to read the middleware a helper injects into every
 * door it opens, because NodeBB's is `authenticateRequest` and it lets anonymous callers
 * straight through. This is the other list, and it is ordinary evidence:
 *
 *   const middlewares = [middleware.ensureLoggedIn, middleware.admin.checkPrivileges];
 *   setupApiRoute(router, 'get', '/analytics', [...middlewares], controllers…);
 *
 * `checkPrivileges` refuses a guest outright. Written beside the door by the person
 * declaring it, it is the same evidence as `router.get('/x', requireAuth, handler)` — and
 * withholding it left 21 of NodeBB's `/api/v3/admin/*` doors reading as unchecked.
 *
 * Three shapes, because the list is usually assembled rather than written out: the name
 * on its own, inside an array literal, and spread from a local the file built earlier.
 * The spread is resolved through the identifier's symbol rather than by scanning the
 * file, so a `middlewares` declared inside a factory is still found — the scope trap
 * that hid every one of Ghost's routers in #204.
 */
function helperGuards(call: CallExpression, ctx: DetectorContext): GuardInfo[] {
  const guards: GuardInfo[] = [];
  const seen = new Set<string>();

  const consider = (node: Node): void => {
    const name = dottedName(Node.isCallExpression(node) ? node.getExpression() : node);
    if (!name || seen.has(name)) return;
    seen.add(name);
    const guard = guardFromName(name, ctx, Node.isCallExpression(node) ? node.getExpression() : node);
    if (guard) guards.push({ ...guardAt(guard, call.getStartLineNumber()), how: 'middleware' });
  };

  const expand = (node: Node, depth: number): void => {
    if (depth > 2) return;
    if (Node.isArrayLiteralExpression(node)) {
      for (const element of node.getElements()) expand(element, depth + 1);
      return;
    }
    if (Node.isSpreadElement(node)) {
      const inner = node.getExpression();
      for (const declared of arrayBehind(inner)) expand(declared, depth + 1);
      return;
    }
    consider(node);
  };

  for (const arg of call.getArguments()) expand(arg, 0);
  return guards;
}

/** The elements of `const x = [a, b]`, given the `x` in `...x`. */
function arrayBehind(node: Node): Node[] {
  if (!Node.isIdentifier(node)) return [];
  const declarations = node.getSymbol()?.getDeclarations() ?? [];
  for (const declaration of declarations) {
    if (!Node.isVariableDeclaration(declaration)) continue;
    const initializer = declaration.getInitializer();
    if (initializer && Node.isArrayLiteralExpression(initializer)) return initializer.getElements();
  }
  return [];
}

function helperRouteCall(call: CallExpression, ctx: DetectorContext): void {
  const callee = dottedName(call.getExpression());
  if (!callee) return;

  const args = call.getArguments();
  if (args.length < 2) return;

  const literals = args.map((arg) => literalString(arg));
  if (!literals.some((value) => value !== null && value.startsWith('/'))) return;

  ctx.emit({
    type: 'helper-route-call',
    callee,
    args: literals,
    names: args.map((arg) => (Node.isIdentifier(arg) ? arg.getText() : dottedName(arg))),
    guards: helperGuards(call, ctx),
    framework: serverFrameworks(ctx)[0] ?? 'HTTP',
    path: ctx.ref.relPath,
    line: call.getStartLineNumber(),
    nodeId: ctx.enclosing(call),
    snippet: `${callee}(…)`,
  });
}

/**
 * `const BASE_API_PATH = '/ghost/api'` — a name a mount elsewhere may be written with.
 *
 * Only values that begin with a slash, for the reason the Python side gives: a prefix is
 * the one that starts with one, and `https://updates.example/…` is somebody else's
 * address that would only collide with a real one. The merge layer is what turns a name
 * back into a path, and it already refuses when two files disagree about the value.
 */
function pathConstant(decl: VariableDeclaration, ctx: DetectorContext): void {
  const name = decl.getNameNode();
  if (!Node.isIdentifier(name)) return;
  const value = literalString(decl.getInitializer());
  if (!value || !value.startsWith('/')) return;
  ctx.emit({
    type: 'path-constant',
    name: name.getText(),
    value,
    path: ctx.ref.relPath,
    line: decl.getStartLineNumber(),
  });
}

/**
 * `app.use('/api/users', usersRouter)` and Hono's `app.route('/api', users)` — the line
 * that decides what every route in another file is actually called.
 *
 * A bare `app.use(thing)` counts too: no prefix of its own, but it is what links a
 * sub-router to whatever the parent was mounted under. Only identifiers that resolve to
 * this repo's own code are followed, so `app.use(cors())` and `app.use(morgan)` cannot
 * turn a logger into a router.
 */
function routerMount(call: CallExpression, ctx: DetectorContext): void {
  const dotted = dottedName(call.getExpression());
  if (!dotted?.includes('.')) return;
  const parts = dotted.split('.');
  const method = parts[parts.length - 1];
  // Anything but `use`/`route` is only a mount if this project declared it as one, and
  // that is a fact from another file. So the method travels with the finding and the
  // merge layer, which has seen every file, decides. See `MountMethodFinding`.
  if (!COULD_MOUNT.test(method)) return;
  const hostVar = parts[parts.length - 2];
  // A router this file was *handed* is not built here and cannot be recognised by what
  // it was constructed from, so the only other thing it can be recognised by is the
  // name — and a name is a convention (#234). NodeBB carries 204 of its addresses on a
  // parameter that happens to be spelled `router`; rename it and they collapse to 2.
  //
  // The evidence that settles it is the argument: you cannot mount a sub-router onto
  // something that is not a router. So a parameter used as a `use` receiver is allowed
  // through here, and the *merge* decides — the finding is dropped unless the module
  // named in the argument really does build a router (`Builds.childOf`).
  if (!looksLikeRouter(hostVar, ctx) && !handedOver(call.getExpression())) return;

  const args = call.getArguments();
  const prefix = literalString(args[0]);
  if (prefix !== null && !prefix.startsWith('/')) return;

  // `lazyUse(BASE_API_PATH, …)`. Carried as a name because JavaScript will not say
  // whether it is a path or a middleware, and resolved only if the repo declares it as
  // a path constant — see `prefixOnlyIfNamed`.
  const named = prefix === null && args.length > 1 ? dottedName(args[0]) : null;

  // Hono's `.route(path, app)` takes exactly one; Express's `.use` takes a chain.
  for (const arg of prefix === null && named === null ? args : args.slice(1)) {
    const target = mountedRouter(arg, ctx);
    if (!target) continue;
    ctx.emit({
      type: 'router-mount',
      path: ctx.ref.relPath,
      hostVar,
      childModule: target.module,
      childVar: target.varName,
      childName: mountedName(arg),
      hasPrefix: prefix !== null || named !== null,
      prefix,
      prefixName: named,
      prefixOnlyIfNamed: named !== null,
      method,
      line: call.getStartLineNumber(),
    });
  }
}

/**
 * `require('./routes')(app)` and `registerRoutes(app)` — the app handed to another file
 * as an argument, on a line the reader can see (#206).
 *
 * This is the CommonJS half of "where was the route registered". A mount says *this
 * router hangs under that one*; a handoff says *this module was given the router itself*,
 * and everything it writes on the parameter it received is registered at the call's own
 * line. `const app = express(); require('./public')(app); app.use(requireAuth)` puts
 * `/health` above the gate from a file that never mentions the gate — and today the map
 * says the gate covers it.
 *
 * The argument has to be a bare identifier this file thinks is a router, and the callee
 * has to resolve to code in this repo. Both halves matter: `http.createServer(app)` hands
 * the app to a package, and a package's internals are not where routes are declared; and
 * a property access as the argument (`app.locals`, `config.app`) is not the router.
 *
 * Mounts are skipped rather than double-read. `app.use('/api', users)` is already a
 * `router-mount` and already ordered by {@link registeredAboveTheGate}; reading it a
 * second time here would say the same thing in a weaker way, since a handoff cannot see
 * which of several arguments was the router.
 */
function routerHandoff(call: CallExpression, ctx: DetectorContext): void {
  const callee = call.getExpression();

  // `app.use(...)`, `app.get(...)`, `router.route(...)`: the router is the *receiver*
  // here, not a passenger. Its ordering is the mount rule's to answer.
  const dotted = dottedName(callee);
  if (dotted?.includes('.')) {
    const parts = dotted.split('.');
    const receiver = parts[parts.length - 2];
    if (receiver && isRouter(receiver, ctx.locals)) return;
  }

  const target = handoffTarget(callee, ctx);
  if (!target) return;

  for (const arg of call.getArguments()) {
    if (!Node.isIdentifier(arg)) continue;
    const hostVar = arg.getText();
    if (!isRouter(hostVar, ctx.locals)) continue;
    ctx.emit({
      type: 'router-handoff',
      path: ctx.ref.relPath,
      hostVar,
      targetModule: target,
      line: call.getStartLineNumber(),
      scope: sequenceOf(call, ctx.sf),
    });
    return;
  }
}

/**
 * The module a call hands its arguments to, or null when that is not this repo's code.
 *
 * Three spellings, and they are the three CommonJS actually writes:
 *
 *   require('./routes')(app)   — the module invoked where it is loaded
 *   routes(app)                — a name bound by an import or an earlier `require`
 *   routes.setup(app)          — a method on one
 *
 * External packages are refused outright. Whatever `express.static(app)` or
 * `winston.info(app)` does with the argument, it does not declare routes in a file this
 * analysis can read, and a finding pointing into `node_modules` can only ever match
 * nothing or match by accident.
 */
function handoffTarget(callee: Node, ctx: DetectorContext): string | null {
  // `require('./routes')(app)` — the specifier is right there in the callee.
  if (Node.isCallExpression(callee)) {
    const specifier = requireSpecifier(callee);
    return specifier ? importedModule(ctx.ref.relPath, specifier) : null;
  }

  const root = Node.isIdentifier(callee) ? callee.getText() : dottedName(callee)?.split('.')[0];
  if (!root) return null;
  const imported = ctx.imports.get(root);
  if (!imported || imported.external) return null;
  return importedModule(ctx.ref.relPath, imported.module);
}

/**
 * The run of statements a call belongs to: its innermost enclosing function, or the
 * whole file when it has none.
 *
 * Line numbers are only an ordering while both statements are in one sequence. A
 * `function wire(app) { require('./x')(app) }` at the top of a file has a smaller line
 * number than the `app.use(auth)` at the bottom and runs *after* it, so the merge checks
 * that the gate falls in this span before it compares — see {@link RouterHandoffFinding}.
 */
function sequenceOf(call: CallExpression, sf: SourceFile): { from: number; to: number } {
  const fn = call.getFirstAncestor(
    (node) =>
      Node.isFunctionDeclaration(node) ||
      Node.isFunctionExpression(node) ||
      Node.isArrowFunction(node) ||
      Node.isMethodDeclaration(node) ||
      Node.isConstructorDeclaration(node),
  );
  if (fn) return { from: fn.getStartLineNumber(), to: fn.getEndLineNumber() };
  return { from: 1, to: sf.getEndLineNumber() };
}

/**
 * Whether a `use` receiver is something this function was given rather than built (#234).
 *
 * ```js
 * Write.reload = async (params) => {
 *     const { router } = params;
 *     router.use('/api/v3/users', require('./users')());
 * ```
 *
 * `router` is destructured from a parameter. Nothing in this file says what it is, and
 * `looksLikeRouter` only lets it through because `ROUTER_NAMES` matches the word — which
 * is a coincidence of spelling standing under 204 of NodeBB's addresses.
 *
 * Two shapes: the parameter used directly, and one property pulled off it, which is how
 * an options object is unpacked. Resolved through the identifier's symbol, so a shadowed
 * name cannot be mistaken for the outer one.
 *
 * Deliberately not "any identifier this file did not build". The point is to recognise a
 * *handover* — a value that arrived from a caller — because that is the case where the
 * evidence genuinely lives in another file. A local built from something unrecognised is
 * a different question and is still declined.
 */
function handedOver(callee: Node): boolean {
  if (!Node.isPropertyAccessExpression(callee)) return false;
  const receiver = callee.getExpression();
  if (!Node.isIdentifier(receiver)) return false;

  for (const declaration of receiver.getSymbol()?.getDeclarations() ?? []) {
    if (Node.isParameterDeclaration(declaration)) return true;
    if (!Node.isBindingElement(declaration)) continue;
    // `const { router } = params` — the binding sits in a pattern whose declaration is
    // initialised from something, and that something has to be a parameter too.
    const variable = declaration.getFirstAncestorByKind(SyntaxKind.VariableDeclaration);
    const initializer = variable?.getInitializer();
    if (!initializer || !Node.isIdentifier(initializer)) continue;
    const source = initializer.getSymbol()?.getDeclarations() ?? [];
    if (source.some((node) => Node.isParameterDeclaration(node))) return true;
  }
  return false;
}

/**
 * Method names worth carrying to the merge layer at all.
 *
 * `use` and `route` are mounts everywhere. Beyond them only a name a project could
 * plausibly have given its own wrapper is worth the finding — Ghost's is `lazyUse` —
 * and the merge still throws it away unless that project declared it. This is a filter
 * on noise, not the check: the check is `MountMethodFinding`.
 */
const COULD_MOUNT = /^(use|route|\w*[uU]se)$/;

/**
 * The router an argument to `use` stands for, in the four spellings that are one.
 *
 * ESM writes the name and CommonJS writes the module, and Ghost writes both at once —
 * `backendApp.use('/ghost', …, require('../admin')())` mounts a router that has no name
 * anywhere for a resolver to match on (#204). Four shapes, and every one of them is a
 * literal specifier or a binding the file already declared:
 *
 *   app.use('/api', users)              — the name, which is what ESM produces
 *   app.use('/api', routes())           — a factory, called on a name bound by a require
 *   app.use('/api', require('./users')) — the module itself
 *   app.use('/api', require('./x')())   — a factory on the module, which is Ghost's
 *
 * Deliberately not a property access: `app.use(sentry.errorHandler)` and
 * `app.use(bodyParser.json({…}))` are the overwhelming majority of what sits in these
 * argument lists, and reading one of them as a router would put every route in the file
 * under a prefix it does not have. A wrong address is worse than a missing one — it is
 * printed as a fact and nothing about it looks wrong.
 */
function mountedRouter(
  arg: Node,
  ctx: DetectorContext,
): { module: string | null; varName: string | null } | null {
  if (Node.isIdentifier(arg)) return mountTarget(arg.getText(), ctx);

  if (!Node.isCallExpression(arg)) return null;

  // `require('./users')` — the module handed over whole.
  const direct = requireSpecifier(arg);
  if (direct) return { module: importedModule(ctx.ref.relPath, direct), varName: null };

  const callee = arg.getExpression();

  // `require('./admin')()` — the factory Ghost mounts with.
  if (Node.isCallExpression(callee)) {
    const inner = requireSpecifier(callee);
    return inner ? { module: importedModule(ctx.ref.relPath, inner), varName: null } : null;
  }

  // `routes()` — a factory on a name this file bound. Resolved the same way the plain
  // identifier is, so a package (`cors()`, `morgan()`) still comes back null.
  if (Node.isIdentifier(callee)) return mountTarget(callee.getText(), ctx);

  return null;
}

/**
 * The name a mounted argument was written under here, in the two spellings that have
 * one: `authRouter` and `routes()`. `require('./users')` names nothing.
 *
 * Deliberately the *written* name rather than the resolved one. What this answers is
 * "which argument of this call was the router", and the other reader of the same call
 * knows its arguments by the names in front of it.
 */
function mountedName(arg: Node): string | null {
  if (Node.isIdentifier(arg)) return arg.getText();
  if (!Node.isCallExpression(arg)) return null;
  const callee = arg.getExpression();
  return Node.isIdentifier(callee) ? callee.getText() : null;
}

/** `require('./x')` → `./x`, and null for anything that is not exactly that. */
function requireSpecifier(call: CallExpression): string | null {
  const callee = call.getExpression();
  if (!Node.isIdentifier(callee) || callee.getText() !== 'require') return null;
  return literalString(argAt(call, 0));
}

/**
 * The file a mounted router lives in, or null when the name is not this repo's.
 *
 * A default export gives no name to match on, so the child is left unnamed and the
 * merge layer accepts it only if that file declares exactly one router — the same "one
 * candidate or nothing" rule the rest of this resolution uses.
 */
function mountTarget(name: string, ctx: DetectorContext): { module: string | null; varName: string | null } | null {
  const imported = ctx.imports.get(name);
  if (imported) {
    if (imported.external) return null;
    return {
      module: importedModule(ctx.ref.relPath, imported.module),
      varName: imported.imported === 'default' || imported.imported === '*' ? null : imported.imported,
    };
  }
  const local = ctx.locals.get(name);
  if (local && isRouterCallee(local.callee)) return { module: null, varName: name };
  return null;
}

/**
 * `./routes/users` from `src/app.ts` → `src/routes/users`.
 *
 * A bare-but-internal specifier (`@/routes/users`) keeps only the part after the alias:
 * what the alias points at lives in a tsconfig this layer does not read, and the merge
 * matches on the tail anyway.
 */
function importedModule(fromRelPath: string, specifier: string): string {
  if (!specifier.startsWith('.')) return withoutIndex(withoutExtension(specifier.replace(/^[@~#]\/?/, '')));
  const parts = fromRelPath.split('/').slice(0, -1);
  for (const segment of withoutExtension(specifier).split('/')) {
    if (segment === '.' || segment === '') continue;
    if (segment === '..') parts.pop();
    else parts.push(segment);
  }
  return withoutIndex(parts.join('/'));
}

/**
 * `./routes/index.js` names the same module as `./routes`, and the router built in
 * `routes/index.ts` is keyed by the folder (`moduleOf`). Spelling the `index` out — which
 * ESM imports with an extension have to do — used to leave the mount pointing at a module
 * nothing answered to, and every door under it lost the prefix in front (`/accounts`
 * instead of `/api/v1/accounts`).
 */
function withoutIndex(module: string): string {
  return module.replace(/(^|\/)index$/, '');
}

/**
 * Drops a module extension, and only a module extension.
 *
 * `./admin.routes` is a whole file name, not a name with a suffix on it. Trimming
 * everything after the last dot turns it into `./admin`, which matches nothing — and
 * `thing.routes.ts`, `thing.controller.ts`, `thing.module.ts` is the ordinary way a
 * NestJS repo is laid out, so the mount is lost on exactly the projects that mount most.
 * A specifier only ever carries an extension in ESM-style imports (`./admin.routes.js`).
 */
function withoutExtension(specifier: string): string {
  return specifier.replace(/\.[cm]?[jt]sx?$/, '');
}

/** `app.setGlobalPrefix('api')` — one line that renames every route NestJS serves. */
function globalPrefix(call: CallExpression, ctx: DetectorContext): void {
  if (!dottedName(call.getExpression())?.endsWith('.setGlobalPrefix')) return;
  const prefix = literalString(argAt(call, 0));
  if (!prefix) return;
  ctx.emit({
    type: 'global-prefix',
    framework: 'NestJS',
    prefix,
    path: ctx.ref.relPath,
    line: call.getStartLineNumber(),
  });
}

/**
 * Which server framework is in play — asked of the manifest *and* of the file itself.
 *
 * The manifest alone is not evidence enough, and a repo with no manifest at all is not
 * a repo with no doors. `NodeBB/NodeBB` keeps its `package.json` in `install/` and
 * copies it into place during setup, so a checked-out clone has none — and 927 files
 * and 150,000 lines of Express came out as two ways in, no framework, and the archetype
 * "a service other things call, no interface files". For a forum with a full web UI.
 *
 * Nothing was unreadable and nothing warned: the whole route detector is gated on this
 * answer, so the map was confident and empty, which is the shape of wrong this project
 * is built to avoid.
 *
 * `require('express')` in the file doing the routing is the better evidence anyway. A
 * manifest says what somebody declared; the import says what this code uses.
 */
function serverFrameworks(ctx: DetectorContext): string[] {
  return SERVER_PACKAGES.filter(({ pkg }) => ctx.signals.packages.has(pkg) || ctx.packages.has(pkg)).map(
    ({ name }) => name,
  );
}

/** `app.post('/users', requireAuth, createUser)` */
function routeCall(call: CallExpression, ctx: DetectorContext): void {
  const dotted = dottedName(call.getExpression());
  if (!dotted || !dotted.includes('.')) return;

  const parts = dotted.split('.');
  const method = parts[parts.length - 1];
  if (!ROUTER_METHODS.has(method)) return;

  const holder = parts[parts.length - 2];
  if (!looksLikeRouter(holder, ctx)) return;

  const frameworks = serverFrameworks(ctx);
  const bound = frameworkFor(holder, ctx);
  const framework = bound ?? frameworks[0] ?? 'HTTP';

  // Both rules below relax something, so both ask `bound` rather than `framework`: the
  // holder has to have been *resolved* to a Koa router, not merely live in a repository
  // that has Koa somewhere in its manifest. `looksLikeRouter` accepts a bare `app`,
  // `api`, `server` or `r` on the name alone, and `frameworks[0]` in a Koa-only repo
  // would hand every one of them the relaxation — turning `api.get('users')` on an HTTP
  // client into a way in. Requiring the binding costs nothing real: outline's routers are
  // `const router = new Router()` against an imported `koa-router`, which resolves.
  const koa = bound === 'Koa';

  // Koa's router names a route by putting the name *first*: `router.get('user',
  // '/users/:id', handler)`, told apart from an ordinary registration by the second
  // argument also being a string. Verified against `koa-router@7.4.0` rather than
  // assumed — that layer comes back as `{name: 'user', path: '/users/:id'}`.
  const named = koa && literalString(argAt(call, 1)) !== null;
  const pathArg = argAt(call, named ? 1 : 0);
  // A path written as a constant is as fixed as one written inline:
  // `app.post(AUTH_ROUTES.login, …)` with `AUTH_ROUTES` an `as const` object in another
  // file is `/api/auth/login`, and some agent-built Fastify apps register every route that way.
  const route = literalString(pathArg) ?? exactConstantString(pathArg);
  if (!route) {
    // A registration whose address could not be read. Not a door we can name — but it
    // is evidence this app registers routes in a way App Atlas cannot follow, which is
    // what the access gate needs to know before it gives any safety headline.
    if (pathArg && !Node.isStringLiteral(pathArg) && !Node.isNoSubstitutionTemplateLiteral(pathArg) && (bound || frameworks.length > 0) && handsOverAHandler(call, named ? 1 : 0)) {
      ctx.emit({ type: 'route-unread', framework, path: ctx.ref.relPath, line: call.getStartLineNumber() });
    }
    return;
  }

  // A path without a leading slash is not an address, and for most frameworks it is not
  // a path at all: Express reads `app.get('trust proxy')` as a settings *getter*, and
  // sails has exactly that line. Counted before relaxing it, on the rule this backlog
  // keeps re-learning — Ghost alone has 5,786 slashless calls on a router-shaped method,
  // nearly all of them `config.get('url')` and `Map.get`, so the check is load-bearing
  // and stays everywhere it is not disproved.
  //
  // Koa is where it is disproved: its router accepts a relative path, and its users write
  // them. outline declares 192 of its 226 routes as `router.post('documents.list', …)`
  // and reported 29 ways in out of 226 (#269).
  const relative = !route.startsWith('/');
  if (relative && !koa) return;

  // And something to answer at it. A registration hands over a handler; an HTTP *client*
  // takes a path and query parameters and hands over nothing, and the two are otherwise
  // spelled from the same five tokens (#236):
  //
  //   app.get('/res_redirect/1', (_req, res) => res.redirect('/'))   a door
  //   api.delete('/canned-responses', { _id: cannedResponseId })     a call to one
  //
  // Rocket.Chat is what this is measured on. It reported 163 ways in, and 150 of them were
  // its Playwright suite calling a deployed Rocket.Chat over HTTP — while its ~173 real
  // `API.v1.addRoute(…)` registrations came out as none. The map was the test suite's
  // outbound traffic with the application missing.
  //
  // Three wrong things came from the one mistake, and the third is why this is a rule
  // rather than a tidy-up. The addresses were fragments — that client prepends
  // `API_PREFIX = '/api/v1'` — printed as whole and resolved, which is #199. And found in
  // a spec they were marked `declaredInTest`, whose verdict reads "nobody outside a test
  // run can knock on this", said about `/api/v1/canned-responses`.
  //
  // The receiver cannot do this job: `looksLikeRouter` accepts `app`, `api`, `server` or
  // `r` on the name alone, and the comment above already names `api.get('users')` on an
  // HTTP client as the risk it runs. Nor can the path — both are leading-slash strings.
  //
  // Express agrees with the shape of the question. `app.get('/x')` with no handler
  // registers nothing, and `app.get('trust proxy')` is the settings getter the
  // leading-slash rule above exists to catch; this is the same fact one argument along.
  //
  // What it deliberately does not do is judge *which* argument is the handler. Frameworks
  // disagree about the order and about how many middlewares sit in between, so the
  // question asked is the one every one of them answers the same way — is there anything
  // here that could run — and a maybe is read as a yes. `#247`'s doors are the reason:
  // Sails stands its entire surface up inside its own suite, handler and all, and those
  // are real doors for the length of a run.
  if (!handsOverAHandler(call, named ? 1 : 0)) return;

  const httpMethod = method === 'all' ? 'ANY' : method.toUpperCase();
  // The stop-the-caller rule: middleware that refuses, or a call at the top of the
  // handler whose function refuses (`requirePerson(c)` → `throw new HttpError(401)`).
  const stops = routeStops(call, named ? 1 : 0, ctx, framework === 'Hono');
  const args = call.getArguments();
  const pin = pinnedHandler(args[args.length - 1], call, ctx);
  const facts = pin.handlerIsScope ? null : factsFor(args[args.length - 1], ctx);
  const limits = routeLimits(args.slice((named ? 1 : 0) + 1, -1), ctx);
  const finding: EndpointFinding = {
    type: 'endpoint',
    endpointKind: 'http-route',
    key: `${httpMethod} ${route}`,
    name: `${httpMethod} ${route}`,
    method: httpMethod,
    route,
    framework,
    writes: WRITE_METHODS.has(httpMethod),
    guards: mergeStops(middlewareGuards(call, ctx, framework === 'Hono'), stops.guards),
    firstCalls: stops.firstCalls,
    ...(stops.notRefusing ? { firstCallsNotRefusing: stops.notRefusing } : {}),
    site: ctx.site(call, `${dotted}('${route}', …)`),
    // The function that answers this door: an inline handler's own box, or a named
    // handler wherever it is declared. Only when neither can be found does the door fall
    // back to the scope it was registered in, marked as only that (#255).
    ...pin,
    ...(facts ? { handlerFacts: facts } : {}),
    ...(limits.length > 0 ? { limits } : {}),
    // Which router this hangs off, so whatever prefix that router was mounted under
    // becomes part of the address before anything is merged.
    routerVar: holder,
  };

  // A relative path is a fragment by definition, and the head is somewhere this pass is
  // not. outline's chain is two hops and one of them is `koa-mount`: `documents.list`
  // becomes `/documents.list` when `api.use('/', documents.routes())` normalises it, and
  // `/api/documents.list` once `mount('/api', api)` puts it back. Printing
  // `documents.list` would give an address nobody can call and `/documents.list` would
  // invent the half that is missing, which is #199. `unreadHead` says the true thing.
  //
  // It renders as `…documents.list` with no slash, and that is deliberate: the separator
  // is not knowable either. `use('/', sub.routes())` normalises to `/documents.list`,
  // while `new Router({prefix: '/api'})` concatenates to `/apidocuments.list` — both
  // measured against koa-router, and a printed `…/` would be picking one.
  ctx.emit(relative ? unreadHead(finding, [ctx.ref.relPath, holder], null) : finding);
}

/**
 * The short form of a Hono route line that receipts show: what the owner wrote, as they
 * would recognise it (`app.post('/api/notes', …)`, `api.openapi(createNote, …)`). A
 * receiver that is itself a long fluent chain is shortened to `.post('/api/notes', …)`
 * rather than printed whole.
 */
function honoSiteLabel(callee: PropertyAccessExpression, kind: string, path: string, first: Node | undefined): string {
  const receiver = callee.getExpression().getText();
  const head = /^[\w$.]{1,40}$/.test(receiver) ? `${receiver}.${kind}` : `.${kind}`;
  if (kind === 'on') return `${head}(…, '${path}', …)`;
  if (kind === 'openapi') {
    const name = first?.getText() ?? '';
    return /^[\w$.]{1,40}$/.test(name) ? `${head}(${name}, …)` : `${head}(…'${path}'…)`;
  }
  return `${head}('${path}', …)`;
}

/**
 * Reads door and mount calls on a proven Hono instance, including fluent chains.
 * OpenAPI descriptions name a door only where an app registers them with a handler.
 */
function honoRouteCall(call: CallExpression, ctx: DetectorContext): boolean {
  const callee = call.getExpression();
  if (!Node.isPropertyAccessExpression(callee)) return false;
  const kind = callee.getName();
  if (!ROUTER_METHODS.has(kind) && !['on', 'openapi', 'doc', 'doc31', 'route', 'use'].includes(kind)) return false;
  const router = honoRouter(callee.getExpression());
  if (!router) return false;
  if (kind === 'use') return true; // Hono uses .route() to mount sub-apps.
  const at = honoRegistration(call, router, ctx.project.root);
  const [first, second] = call.getArguments();
  const unread = () => ctx.emit({ type: 'route-unread', framework: 'Hono', path: ctx.ref.relPath, line: call.getStartLineNumber() });
  if (kind === 'route') {
    const children = honoMountTargets(second);
    if (!children.length) {
      unread();
      return true;
    }
    const prefix = exactConstantString(first);
    for (const child of children) {
      ctx.emit({
        type: 'hono-mount',
        path: ctx.ref.relPath,
        at,
        child: honoRouterKey(child, ctx.project.root),
        prefix: router.prefix === null || prefix === null ? null : joinHonoPath(router.prefix, prefix),
      });
    }
    return true;
  }

  const openapi = kind === 'openapi';
  const docs = kind === 'doc' || kind === 'doc31';
  if ((openapi || docs) && !router.openapi) return true;
  const config = openapi ? honoOpenApiRoute(first) : undefined;
  const pathIndex = kind === 'on' ? 1 : 0;
  const routes = openapi ? (config ? [config.path] : [])
    : kind === 'on' ? stringArray(second)
      : [exactConstantString(first)].filter((value): value is string => value !== null);
  const methods = openapi ? (config ? [config.method] : [])
    : kind === 'on' ? stringArray(first).map((method) => method.toUpperCase()).filter((method) => HTTP_METHODS.includes(method))
      : [docs ? 'GET' : kind === 'all' ? 'ANY' : kind.toUpperCase()];
  const args = call.getArguments();
  const handler = openapi ? second : args.at(-1);
  if (docs ? !second : openapi ? !second || !couldRun(second) : !handsOverAHandler(call, pathIndex)) return true;
  if (!routes.length || !methods.length) {
    unread();
    return true;
  }
  const stops = docs ? { guards: [], firstCalls: [] } : openapi
    ? declarationStops(handlerFunction(handler) ?? call, ctx, true)
    : routeStops(call, pathIndex, ctx, true);
  for (const arg of config?.middleware ?? []) {
    const check = middlewareStop(arg, true);
    if (check) stops.guards.push(stopGuard(check, ctx));
  }
  const pin = pinnedHandler(docs ? undefined : handler, call, ctx);
  const facts = pin.handlerIsScope ? null : factsFor(handler, ctx);
  const limits = routeLimits(config?.middleware ?? args.slice(pathIndex + 1, -1), ctx);
  const dispatch = kind === 'on' && args.length === 3 ? honoDispatchAddresses(handler) : undefined;
  for (const path of routes) {
    const route = router.prefix === null ? `…${joinHonoPath('', path)}` : joinHonoPath(router.prefix, path);
    for (const method of methods) {
      ctx.emit({
        type: 'endpoint',
        endpointKind: 'http-route',
        key: `${method} ${route}`,
        name: `${method} ${route}`,
        method,
        route,
        framework: 'Hono',
        writes: WRITE_METHODS.has(method),
        guards: mergeStops(docs || openapi ? [] : middlewareGuards(call, ctx, true), stops.guards),
        firstCalls: stops.firstCalls,
        ...('notRefusing' in stops && stops.notRefusing ? { firstCallsNotRefusing: stops.notRefusing } : {}),
        site: ctx.site(call, honoSiteLabel(callee, kind, path, first)),
        ...pin,
        ...(facts ? { handlerFacts: facts } : {}),
        ...(limits.length > 0 ? { limits } : {}),
        ...(dispatch && path.endsWith('/*')
          ? { honoDispatch: dispatch.filter((entry) => entry.method === method).map((entry) => entry.path) }
          : {}),
        hono: at,
      });
    }
  }
  return true;
}

/**
 * Hono's `app.on(['GET', 'POST'], '/api/auth/*', handler)`: several methods (or several
 * paths) answered by one handler. Better Auth's own setup guide mounts its handler this
 * way, so without it the door people sign in through was missing from the map.
 */
function honoOnCall(call: CallExpression, ctx: DetectorContext): void {
  const dotted = dottedName(call.getExpression());
  if (!dotted || !dotted.endsWith('.on')) return;
  const parts = dotted.split('.');
  const holder = parts[parts.length - 2];
  if (!looksLikeRouter(holder, ctx)) return;
  const bound = frameworkFor(holder, ctx);
  if (bound !== 'Hono' && !(bound === null && serverFrameworks(ctx).includes('Hono'))) return;
  const methods = stringArray(argAt(call, 0)).map((m) => m.toUpperCase()).filter((m) => HTTP_METHODS.includes(m));
  const routes = stringArray(argAt(call, 1)).filter((r) => r.startsWith('/'));
  if (methods.length === 0 || routes.length === 0 || !handsOverAHandler(call, 1)) return;
  const stops = routeStops(call, 1, ctx, true);
  const args = call.getArguments();
  const pin = pinnedHandler(args[args.length - 1], call, ctx);
  const facts = pin.handlerIsScope ? null : factsFor(args[args.length - 1], ctx);
  for (const route of routes) {
    for (const method of methods) {
      ctx.emit({
        type: 'endpoint',
        endpointKind: 'http-route',
        key: `${method} ${route}`,
        name: `${method} ${route}`,
        method,
        route,
        framework: 'Hono',
        writes: WRITE_METHODS.has(method),
        guards: mergeStops(middlewareGuards(call, ctx, true), stops.guards),
        firstCalls: stops.firstCalls,
        ...(stops.notRefusing ? { firstCallsNotRefusing: stops.notRefusing } : {}),
        site: ctx.site(call, `${dotted}(…, '${route}', …)`),
        ...pin,
        ...(facts ? { handlerFacts: facts } : {}),
        routerVar: holder,
      });
    }
  }
}

/** `fastify.route({ method: 'GET', url: '/users', handler })` */
function fastifyRouteObject(call: CallExpression, ctx: DetectorContext): void {
  const dotted = dottedName(call.getExpression());
  if (!dotted?.endsWith('.route')) return;
  const config = argAt(call, 0);
  const route = exactConstantString(objectProp(config, 'url')) ?? exactConstantString(objectProp(config, 'path'));
  if (!route) return;
  const stops = config && Node.isObjectLiteralExpression(config) ? fastifyObjectStops(config, ctx) : { guards: [], firstCalls: [], notRefusing: undefined };

  const methodNode = objectProp(config, 'method');
  const methods = literalString(methodNode) ? [literalString(methodNode)!] : ['ANY'];
  for (const raw of methods) {
    const method = raw.toUpperCase();
    ctx.emit({
      type: 'endpoint',
      endpointKind: 'http-route',
      key: `${method} ${route}`,
      name: `${method} ${route}`,
      method,
      route,
      framework: 'Fastify',
      writes: WRITE_METHODS.has(method),
      // A hook that refuses is a check with a receipt. A hook that could not be read is
      // still named, but only as a name: it no longer makes the door "checked" by itself.
      guards: stops.guards.length > 0
        ? stops.guards
        : objectProp(config, 'preHandler') || objectProp(config, 'onRequest')
          ? [
              {
                name: 'preHandler',
                how: 'config',
                provider: 'custom',
                path: ctx.ref.relPath,
                line: call.getStartLineNumber(),
                confidence: 'likely',
                basis: 'name',
              },
            ]
          : [],
      firstCalls: stops.firstCalls,
      ...(stops.notRefusing ? { firstCallsNotRefusing: stops.notRefusing } : {}),
      site: ctx.site(call, `route({ method: '${method}', url: '${route}' })`),
      ...fastifyPin(objectProp(config, 'handler'), call, ctx),
    });
  }
}

/** The handler of a `fastify.route({ … })` object, pinned, with what it does with the request. */
function fastifyPin(handler: Node | undefined, call: CallExpression, ctx: DetectorContext) {
  const pin = pinnedHandler(handler, call, ctx);
  const facts = pin.handlerIsScope ? null : factsFor(handler, ctx);
  return { ...pin, ...(facts ? { handlerFacts: facts } : {}) };
}

/** What a pinned handler does with the request — see `handlerfacts.ts`. */
function factsFor(handler: Node | undefined, ctx: DetectorContext): HandlerFacts | null {
  const fn = inlineFunction(handler) ?? handlerFunction(handler);
  return fn ? readHandler(fn, ctx) : null;
}

/**
 * The stop-the-caller rule on a `fastify.route({ … })` object: its hooks, then the top
 * of its handler. Read through `routeStops` by treating the object as the options bag
 * and the handler as the last argument.
 */
function fastifyObjectStops(config: Node, ctx: DetectorContext): { guards: GuardInfo[]; firstCalls: string[]; notRefusing?: string[] } {
  const handler = objectProp(config, 'handler');
  const guards: GuardInfo[] = [];
  let firstCalls: string[] = [];
  let notRefusing: string[] | undefined;
  const hooks = ['onRequest', 'preParsing', 'preValidation', 'preHandler']
    .map((hook) => objectProp(config, hook))
    .filter((value): value is Node => Boolean(value))
    .flatMap((value) => (Node.isArrayLiteralExpression(value) ? value.getElements() : [value]));
  for (const hook of hooks) {
    const check = middlewareStop(hook);
    if (check) guards.push(stopGuard(check, ctx));
  }
  const fn = handlerFunction(handler);
  if (fn) {
    const top = stopAtTop(fn);
    if (top.check) guards.push(stopGuard(top.check, ctx));
    firstCalls = top.firstCalls;
    notRefusing = top.notRefusing;
  }
  return { guards, firstCalls, ...(notRefusing ? { notRefusing } : {}) };
}

/**
 * A Restivus registration, in either of the two spellings (#236).
 *
 *   API.v1.addRoute(
 *     'canned-responses.get',
 *     { authRequired: true, permissionsRequired: ['view-canned-responses'] },
 *     { async get() { … } },
 *   );
 *
 *   API.v1.get('licenses.info', { authRequired: true, … }, async function action() { … });
 *
 * The shape is Restivus', and Rocket.Chat's `APIClass` is descended from it — its own
 * stack traces still name `packages/nimble_restivus/lib/route.coffee`. It declares its
 * entire HTTP surface these two ways, 462 times, and every one of them was read as
 * nothing. What the map showed instead was 13 doors, none of them the API: a chat server
 * with almost no way in, which is the direction of error this project exists to prevent.
 *
 * Neither spelling is a variant of `app.get(path, handler)` that `routeCall` could be
 * stretched to cover, and they fail to be one for opposite reasons. `addRoute` has no
 * verb in the callee at all — it is the *key* of the object handed over last, so one call
 * is as many doors as it has keys. The typed form has the verb in the right place and the
 * path in the wrong one: relative, on a receiver named `v1`. See `typedVerb`.
 *
 * ## What makes it a registration
 *
 * The name will not do it. `addRoute` is vue-router's too, with the same two arities: a
 * record on its own, and a parent name with a child record — `router.addRoute('admin',
 * { path: 'users', component: AdminUsers })` is a string and an object and a path, and
 * what it registers is a screen. Route tries have one as well.
 *
 * What separates them is #300's fact one level in. A registration hands over handlers,
 * and here they arrive keyed by verb: `{ async get() {…}, async post() {…} }` is a
 * framework being told what answers GET and what answers POST, and there is no reading of
 * it that is not a route. `{ path: 'users', component: … }` has no verb key.
 *
 * Restivus also documents `get: { authRequired: true, action() {…} }`, and `APIClass`
 * generates exactly that internally. It is not read here, because no site in the corpus
 * writes it — reading a shape nobody uses would be a rule with nothing to measure it
 * against, which is #281.
 *
 * ## The address stays half-read
 *
 * `canned-responses.get` answers at `/api/v1/canned-responses.get`, and that head is
 * assembled at runtime from two fields of a class and a mount in another file:
 *
 *   this.apiPath = [properties.apiPath, properties.version].filter(Boolean).join('/')
 *
 * So it is printed as unread — `…canned-responses.get`, no separator — which is #199 and
 * #269's answer rather than a new one. `/canned-responses.get` would be an address
 * nobody can call.
 *
 * ## The framework
 *
 * `Restivus`, because that is the convention that found it and it is the one label that
 * is true of all 462. Rocket.Chat serves them over Hono today and its manifest also
 * names Express; picking either from the manifest would put a wrong fact on the card,
 * and it would hand these doors whatever global prefix that framework was given.
 */
function restivusRoute(call: CallExpression, ctx: DetectorContext): void {
  const dotted = dottedName(call.getExpression());
  if (!dotted?.includes('.')) return;

  const route = literalString(argAt(call, 0));
  if (!route) return;

  const args = call.getArguments();
  const called = dotted.slice(dotted.lastIndexOf('.') + 1);
  const verbs = called === 'addRoute' ? verbKeyedHandlers(args[args.length - 1]) : typedVerb(called, args);
  if (verbs.length === 0) return;

  // `(path, options, …)` and `(path, handlers)` are both written; the options are
  // whatever sits between the path and the last argument, and there is nothing to read
  // when nothing does.
  const options = args.length > 2 ? args[1] : undefined;
  // `authRequired: false` is somebody writing down that this door is open on purpose —
  // the same statement Strapi's `auth: false` makes, and `permitsEverything` reads off a
  // Nest guard (#152).
  const open = objectProp(options, 'authRequired')?.getText() === 'false';

  for (const { verb, at } of verbs) {
    const finding: EndpointFinding = {
      type: 'endpoint',
      endpointKind: 'http-route',
      key: `${verb} ${route}`,
      name: `${verb} ${route}`,
      method: verb,
      route,
      framework: 'Restivus',
      writes: WRITE_METHODS.has(verb),
      ...(open ? { declaredPublic: true } : {}),
      guards: restivusGuards(options, verb, ctx),
      site: ctx.site(at, label(called, route, verb)),
      handlerId: ctx.enclosing(call),
      handlerIsScope: true,
    };
    // Always hedged, and not because of the leading slash. `apiPath` prepends whether or
    // not the subpath starts with one: `/federation/matrixIds.verify` is registered with
    // it and answers at `/api/v1/federation/matrixIds.verify` all the same, so a resolved
    // address would be wrong in the one case that looks resolvable.
    ctx.emit(unreadHead(finding, [ctx.ref.relPath, called], null));
  }
}

/**
 * The verbs a Restivus handler object answers, and the node that answers each.
 *
 * Both halves are required and neither is enough alone. A key named `get` proves nothing
 * — `permissionsRequired: { GET: ['view-c'] }` is keyed by verb too, and that is this
 * framework's own options object. A function proves nothing either; `component` and
 * `beforeEnter` are functions on a vue-router record. A verb bound to something callable
 * is the registration.
 */
function verbKeyedHandlers(node: Node | undefined): { verb: string; at: Node }[] {
  if (!node || !Node.isObjectLiteralExpression(node)) return [];
  const found: { verb: string; at: Node }[] = [];
  for (const prop of node.getProperties()) {
    if (Node.isMethodDeclaration(prop)) {
      if (VERB_KEYS.has(prop.getName())) found.push({ verb: prop.getName().toUpperCase(), at: prop });
      continue;
    }
    if (!Node.isPropertyAssignment(prop)) continue;
    const name = prop.getName().replace(/^['"`]|['"`]$/g, '');
    if (!VERB_KEYS.has(name)) continue;
    const value = prop.getInitializer();
    if (!value || !couldRun(value)) continue;
    found.push({ verb: name.toUpperCase(), at: value });
  }
  return found;
}

/**
 * The other spelling: `API.v1.get('licenses.info', { authRequired: true, … }, action)`,
 * which `APIClass` forwards to `addRoute` with the verb moved into the object. 289 of
 * Rocket.Chat's 462 registrations are written this way — more than the `addRoute` form
 * — and they are the newer half, so reading only the other one would leave the map
 * getting steadily less true as the file moves.
 *
 * This one is shaped exactly like `app.get(path, middleware, handler)`, and `routeCall`
 * is one relaxation away from taking it: the receiver is `v1`, and the path is relative.
 * That relaxation is the rule this backlog keeps re-learning — Ghost has 5,786 slashless
 * calls on a router-shaped method, nearly all of them `config.get('url')` — so nothing
 * here is relaxed. What identifies it is the options object between the two, and only
 * names this framework invented: `authRequired`, `permissionsRequired`,
 * `authOrAnonRequired`, `twoFactorRequired`, `validateParams`. `config.get('url')` has
 * no second argument at all, and no library that is not this one writes those words.
 *
 * 288 of the 289 carry one. The one that does not declares only its response schema,
 * and is left unread rather than reached for by loosening the list to `response` — a
 * word half the ecosystem uses.
 */
function typedVerb(called: string, args: Node[]): { verb: string; at: Node }[] {
  if (!VERB_KEYS.has(called) || args.length < 3) return [];
  if (!RESTIVUS_OPTIONS.some((name) => objectProp(args[1], name))) return [];
  const action = args[2];
  return couldRun(action) ? [{ verb: called.toUpperCase(), at: action }] : [];
}

/**
 * What to print beside the file and line, which is the method as it was written and not
 * the whole chain it was written on.
 *
 * `APIClass`'s verbs return `this`, and Rocket.Chat uses that: one `API.v1` carries
 * eleven registrations in `ee/server/api/abac/index.ts` alone. `dottedName` flattens the
 * chain, so quoting it verbatim gives a reader
 * `API.v1.post.delete.post.put.delete.get.post.post.put.get.delete('abac/attributes/:_id')`
 * — a call nobody wrote, and one that reads as ten methods on one door.
 */
function label(called: string, route: string, verb: string): string {
  return called === 'addRoute'
    ? `addRoute('${route}', … { ${verb.toLowerCase()} })`
    : `${called}('${route}', …)`;
}

const VERB_KEYS = new Set(HTTP_METHODS.map((method) => method.toLowerCase()));

const RESTIVUS_OPTIONS = [
  'authRequired',
  'authOrAnonRequired',
  'permissionsRequired',
  'twoFactorRequired',
  'validateParams',
];

/**
 * The checks on a Restivus route, which are the options with a refusal contract.
 *
 * `authRequired`, `twoFactorRequired` and `permissionsRequired` are enforced by
 * middleware that answers 401 or 403 and never calls `next()` — the framework saying, in
 * as many words, that this is what decides whether the request proceeds, which is the
 * evidence standard `@UseGuards` and Strapi's `policies` meet.
 *
 * Three of the words that identify a registration deliberately do not qualify as one of
 * its checks. `validateParams` refuses a malformed body, not a caller. `license` gates
 * the deployment rather than whoever is knocking, and reading it as a lock would put a
 * check on a door that has none for anybody on a licensed install — the wrong direction,
 * and #241's mistake exactly. `authOrAnonRequired` passes an anonymous caller whenever
 * the setting behind it is on, which is #237: a middleware that reads identity and
 * refuses nobody is not a lock.
 *
 * `permissionsRequired` has three spellings and the last two are keyed by method, so
 * they are read per verb rather than pooled: a permission written under `POST` is not a
 * check on the `GET` that shares the registration.
 */
function restivusGuards(options: Node | undefined, verb: string, ctx: DetectorContext): GuardInfo[] {
  const guards: GuardInfo[] = [];
  const at = (node: Node): Pick<GuardInfo, 'how' | 'provider' | 'path' | 'line' | 'confidence'> => ({
    how: 'config',
    provider: 'Restivus',
    path: ctx.ref.relPath,
    line: node.getStartLineNumber(),
    confidence: 'certain',
  });

  for (const name of ['authRequired', 'twoFactorRequired']) {
    const value = objectProp(options, name);
    if (value?.getText() === 'true') guards.push({ name, ...at(value) });
  }

  const required = objectProp(options, 'permissionsRequired');
  if (required) {
    const forVerb = Node.isObjectLiteralExpression(required)
      ? objectProp(required, verb) ?? objectProp(required, verb.toLowerCase())
      : required;
    const list = forVerb && Node.isObjectLiteralExpression(forVerb) ? objectProp(forVerb, 'permissions') : forVerb;
    for (const name of stringArray(list)) guards.push({ name, ...at(required) });
  }

  return guards;
}

/**
 * What a class contributes to the question of who may call it: the guards written on it,
 * and the class it extends.
 *
 * Neither half is an answer on its own. `@UseGuards(SessionGuard)` two links up the
 * chain is the only place a controller is locked, and the controller's own file will not
 * mention a caller anywhere — so the chain is reported as facts and joined in the merge,
 * where every class in the project is in view. Guard names are carried as checks in
 * their own right because `@UseGuards` is Nest saying, in as many words, that this is
 * what decides whether the request proceeds.
 */
function nestClassChain(cls: ClassDeclaration, ctx: DetectorContext): void {
  const name = cls.getName();
  if (!name) return;
  const guards = decoratorGuards(cls.getDecorator('UseGuards'), ctx);
  const bases = [cls.getExtends()?.getExpression().getText()].filter((base): base is string => Boolean(base));
  // A class that carries nothing and extends nothing is still *declared* — and saying so
  // is the whole protection against name collisions. The merge trusts a name only when
  // exactly one class declares it, and it can only count the declarations it was told
  // about: when the guardless `UsersController` stayed silent, its guarded namesake in
  // another file became "the only UsersController", and its lock walked onto a door it
  // was never written on (#162).

  for (const guard of guards) ctx.emit({ type: 'auth-checker', name: guard.name, guard });
  ctx.emit({
    type: 'auth-alias',
    name,
    depends: guards.map((guard) => guard.name),
    binds: 'UseGuards',
    bases,
    path: ctx.ref.relPath,
    line: cls.getStartLineNumber(),
  });
}

/** `@Controller('users')` with `@Get(':id')` methods inside. */
function nestController(cls: ClassDeclaration, ctx: DetectorContext): void {
  if (!ctx.signals.packages.has('@nestjs/common')) return;
  nestClassChain(cls, ctx);

  const controller = cls.getDecorator('Controller');
  if (!controller) return;

  // `@Controller()` with nothing in it means "no prefix", and that is an address.
  // `@Controller(`${ApiPath.Rest}/metadata/pageLayouts`)` means "a prefix I could not
  // read", and that is not. Both used to produce an empty base, which is how twentyhq/
  // twenty's 141 route decorators collapsed onto 44 doors (#153).
  const prefixArg = controller.getArguments()[0];
  const literalBase = literalString(prefixArg);
  const prefixUnread = prefixArg !== undefined && literalBase === null;
  const base = normalizeSegment(literalBase ?? '');
  const classUseGuards = cls.getDecorator('UseGuards');
  const classGuards = decoratorGuards(classUseGuards, ctx);
  const classDeclaredPublic = declaresPublic(classUseGuards);

  for (const method of cls.getMethods()) {
    for (const name of HTTP_METHODS) {
      const decorator = method.getDecorator(capitalize(name.toLowerCase()));
      if (!decorator) continue;
      const sub = normalizeSegment(literalString(decorator.getArguments()[0]) ?? '');
      const path = `/${[base, sub].filter(Boolean).join('/')}`;
      const owner = cls.getName() ?? null;
      const methodUseGuards = method.getDecorator('UseGuards');
      // An unread prefix makes the whole address unknown, and two unknown addresses are
      // not the same door. Discriminated by the *file* plus the class, not the class
      // name alone: a v1/v2 split puts a `UsersController` in two files, and keying on
      // the name merged them back into one entry wearing one of their guards — #153's
      // false green through a smaller hole (#159). A file holds one class of a given
      // name, so file-plus-class-plus-tail is the identity the class name only
      // approximates. The tail is real and is shown; the ellipsis is where the prefix
      // would be, and `unreadHead` is where that sentence is written down once (#245).
      const door: EndpointFinding = {
        type: 'endpoint',
        endpointKind: 'http-route',
        key: `${name} ${path}`,
        name: `${name} ${path}`,
        method: name,
        route: path,
        framework: 'NestJS',
        writes: WRITE_METHODS.has(name),
        // A guard that permits everything is not a lock and not silence either: it is
        // somebody writing down that this door is open on purpose (#152).
        ...(classDeclaredPublic || declaresPublic(methodUseGuards) ? { declaredPublic: true } : {}),
        guards: [...classGuards, ...decoratorGuards(methodUseGuards, ctx)],
        site: ctx.site(method, `@${capitalize(name.toLowerCase())}('${sub}')`),
        handlerId: ctx.enclosing(method),
        // The class this route was declared on, so a check written further up the chain
        // than this file goes can still be found.
        handlerOwner: owner,
      };
      ctx.emit(prefixUnread ? unreadHead(door, [owner], owner) : door);
    }
  }
}

// ---------------------------------------------------------------------------
// Strapi — the route is a data structure, not a call (#246)
// ---------------------------------------------------------------------------

/**
 * `{ method: 'GET', path: '/settings', handler: 'admin-settings.getSettings' }` — a door
 * declared as an object literal in a file nothing calls.
 *
 * Strapi's route helper has exactly **one** call site, so #229's rule finds nothing here:
 * there is no call to read. The doors are 272 object literals across 112 files, and
 * `packages/core/core` reported **2** ways in before this existed. That is the shape of
 * wrong this project is built against — confident and empty, for a CMS whose entire admin
 * API lives in those files.
 *
 * ## Why this is not "any object with a path and a method"
 *
 * That reading is the danger #235 warns about, and Strapi is where it would bite: the
 * React admin declares its *outbound* requests the same way —
 *
 *   query: (args) => ({ url: `/admin/webhooks/${args?.id ?? ''}`, method: 'GET' })
 *
 * Dozens of those, and read as doors they would invent routes the server never serves.
 * What actually keeps them out is that they key the address as **`url`**, not `path` —
 * measured, by deleting the other rule and watching nothing change.
 *
 * The `handler` requirement is therefore a narrowing guard the corpus does not exercise,
 * and it is kept deliberately rather than by oversight: without it the shape being
 * matched is `{ method, path }`, which is the general form #235 says must not be read,
 * and the `url` spelling is one client library's habit rather than a rule. An object
 * naming what answers the request is declaring a door; one saying where to send a fetch
 * is not. It narrows, so it can only ever lose a door, never invent one — and it did lose
 * one until `handler(ctx) { … }` was handled, which is the cost of a rule like this and
 * the reason it is written down.
 *
 * ## The address is deliberately a fragment
 *
 * `/settings` in the upload plugin is served at `/upload/settings`, and nothing in the
 * route file says so — `register-routes.ts` does `router.prefix ?? \`/${pluginName}\``,
 * with the name coming from a registry keyed by the directory the plugin loaded from.
 * The content API adds `strapi.config.get('api.rest.prefix', '/api')` on top, which is a
 * deployment setting. So the head is unread and says so (#245), rather than printing
 * `/settings` as though that were an address somebody could call.
 */
function strapiRoute(node: Node, ctx: DetectorContext): void {
  if (!Node.isObjectLiteralExpression(node)) return;

  const method = literalString(objectProp(node, 'method'))?.toUpperCase();
  if (!method || !STRAPI_METHODS.has(method)) return;
  const route = literalString(objectProp(node, 'path'));
  if (!route?.startsWith('/')) return;
  // Present, whatever it is: a string naming a controller action, an identifier, an
  // array, an inline function, or a method shorthand. `objectProp` is not enough here —
  // it resolves a property to its *initializer*, and `handler(ctx) { … }` has none, which
  // silently dropped the public redirect at the root of every Strapi site.
  if (!node.getProperty('handler')) return;

  const config = objectProp(node, 'config');
  const httpMethod = method === 'ALL' ? 'ANY' : method;
  ctx.emit({
    type: 'endpoint',
    endpointKind: 'http-route',
    key: `${httpMethod} ${route}`,
    name: `${httpMethod} ${route}`,
    method: httpMethod,
    route,
    framework: 'Strapi',
    writes: WRITE_METHODS.has(httpMethod),
    // `auth: false` is somebody writing down that this door is open on purpose — the
    // same statement `permitsEverything` reads off a Nest guard (#152).
    ...(objectProp(config, 'auth')?.getText() === 'false' ? { declaredPublic: true } : {}),
    guards: strapiPolicies(config, ctx),
    site: ctx.site(node, `${httpMethod} ${route}`),
    // The handler is `'admin-settings.getSettings'`, a name in a registry this layer
    // does not resolve. Saying so is better than attributing the door to the route file,
    // which would make an unread controller look like a handler with no checks in it.
    handlerId: null,
    handlerUnlinked: true,
    prefixUnread: true,
  });
}

const STRAPI_METHODS = new Set([...HTTP_METHODS, 'ALL']);

/**
 * The checks on a Strapi route, which are the `policies` and never the `middlewares`.
 *
 * Both keys sit in the same `config` object and the difference is the whole rule. A
 * policy has a refusal contract, written into `services/server/policy.ts`:
 *
 *   const result = await handler(context, config, { strapi });
 *   if (![true, undefined].includes(result)) throw new errors.PolicyError();
 *
 * — the framework saying, in as many words, that this decides whether the request
 * proceeds, which is the same evidence `@UseGuards` carries in Nest. A middleware is
 * `koa-compose`d and promises nothing.
 *
 * Measured across every route file in the repo, the split is not close. All 350-odd
 * policy entries are authorization: `isAuthenticatedAdmin`, `hasPermissions`, `.read`,
 * `.update`, `.publish`. The middleware list is `sso`, `audit-logs`, `review-workflows`
 * — and `rateLimit`, ten times, standing on `/auth/local`, `/auth/local/register`,
 * `/auth/forgot-password` and `/auth/reset-password`. Reading that list would put a lock
 * on the door that hands out sessions, which is exactly what NodeBB's
 * `authenticateRequest` would have done in #229. Same trap, different framework, and the
 * framework itself has already separated the two keys for us.
 *
 * Two spellings, because the schema allows both: the name on its own, and
 * `{ name: 'admin::hasPermissions', config: { actions: [...] } }`.
 */
function strapiPolicies(config: Node | undefined, ctx: DetectorContext): GuardInfo[] {
  const list = objectProp(config, 'policies');
  if (!list || !Node.isArrayLiteralExpression(list)) return [];
  const guards: GuardInfo[] = [];
  for (const element of list.getElements()) {
    const name = literalString(element) ?? literalString(objectProp(element, 'name'));
    if (!name) continue;
    guards.push({
      name,
      how: 'config',
      provider: 'Strapi',
      path: ctx.ref.relPath,
      line: element.getStartLineNumber(),
      confidence: 'certain',
    });
  }
  return guards;
}

/**
 * Gated on the package rather than the file, and that is deliberate.
 *
 * `packages/core/upload/server/src/routes/admin.ts` opens with `export const routes = {`
 * and imports nothing at all — seven doors and not one line saying which framework they
 * belong to. #230's lesson twice over: the file that declares routes is the file least
 * likely to name the framework, so asking the file would switch this off in exactly the
 * case it exists for. The manifest is asked as well as the imports because a plugin
 * depends on `@strapi/utils` without ever depending on `strapi` itself.
 */
export const strapiRoutesDetector: BoundaryDetector = {
  id: 'strapi-routes',
  enabled: (ctx) => strapiInPlay(ctx),
  visit(node, ctx) {
    strapiRoute(node, ctx);
  },
};

function strapiInPlay(ctx: DetectorContext): boolean {
  for (const name of ctx.signals.packages) {
    if (name === 'strapi' || name.startsWith('@strapi/')) return true;
  }
  for (const name of ctx.packages) {
    if (name === 'strapi' || name.startsWith('@strapi/')) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Supabase Edge Functions — deployed HTTP the rest of the repo never mentions
// ---------------------------------------------------------------------------

/**
 * A file under `supabase/functions/<name>/` that calls `Deno.serve(handler)` — or the
 * older `serve(handler)` from the Deno std library — answers HTTP at
 * `/functions/v1/<name>` once deployed. Some projects declare the handler as the
 * default export of the function's entry file. No package.json dependency announces this,
 * so it is gated on the path convention instead: that directory layout *is* the
 * deployment contract.
 */
export const edgeFunctionDetector: BoundaryDetector = {
  id: 'supabase-edge-functions',
  enabled: () => true,
  visit(node, ctx) {
    const name = edgeFunctionName(ctx.ref.relPath);
    if (!name) return;
    const call = Node.isCallExpression(node) ? node : null;
    const dotted = call && dottedName(call.getExpression());
    const defaultHandler = Node.isExportAssignment(node) && !node.isExportEquals() &&
      ctx.ref.relPath.endsWith(`/functions/${name}/index.ts`);
    if (dotted !== 'Deno.serve' && dotted !== 'serve' && !defaultHandler) return;
    const handler = call?.getArguments().at(-1) ?? (Node.isExportAssignment(node) ? node.getExpression() : undefined);

    const route = `/functions/v1/${name}`;
    ctx.emit({
      type: 'endpoint',
      endpointKind: 'http-route',
      key: `ANY ${route}`,
      name: `ANY ${route}`,
      method: 'ANY',
      route,
      framework: 'Supabase Edge Function',
      supabaseFunction: readSupabaseFunction(handler, ctx),
      // The handler takes every method, and what it does inside is its own business.
      writes: false,
      // Supabase verifies the caller's JWT before the function runs unless the
      // project's config turns that off — a default we can't see from here, hence
      // likely rather than certain.
      guards: [
        {
          name: 'JWT verified by the platform (verify_jwt default)',
          how: 'config',
          provider: 'Supabase',
          path: ctx.ref.relPath,
          line: node.getStartLineNumber(),
          confidence: 'likely',
        },
      ],
      site: ctx.site(node, dotted ? `${dotted}(handler)` : 'default edge handler export'),
      handlerId: ctx.enclosing(node),
    });
  },
};

function edgeFunctionName(relPath: string): string | null {
  const match = /(?:^|\/)supabase\/functions\/([^/]+)\//.exec(relPath);
  return match && !match[1].startsWith('_') ? match[1] : null;
}

function decoratorGuards(decorator: ReturnType<ClassDeclaration['getDecorator']>, ctx: DetectorContext): GuardInfo[] {
  if (!decorator) return [];
  return decorator
    .getArguments()
    .filter((arg) => !permitsEverything(arg))
    .map((arg) => ({
      name: arg.getText(),
      how: 'decorator' as const,
      provider: providerForGuardName(arg.getText(), ctx),
      path: ctx.ref.relPath,
      line: decorator.getStartLineNumber(),
      confidence: 'certain' as const,
    }));
}

/** Whether any argument of a `@UseGuards(...)` is a guard that lets everybody through. */
function declaresPublic(decorator: ReturnType<ClassDeclaration['getDecorator']>): boolean {
  return (decorator?.getArguments() ?? []).some((arg) => permitsEverything(arg));
}


/** Middleware arguments sitting between the path and the handler. */
/**
 * The checks the stop-the-caller rule found, added to the ones found by name. One
 * function found both ways is one check: the name-found entry stays (its site is the one
 * older screens point at) and gains the refusal as its receipt.
 */
function mergeStops(named: GuardInfo[], stops: GuardInfo[]): GuardInfo[] {
  const out = [...named];
  for (const stop of stops) {
    const same = out.find((g) => g.name === stop.name);
    if (!same) {
      out.push(stop);
      continue;
    }
    if (same.basis !== 'refusal' && same.basis !== 'library') {
      same.basis = 'refusal';
      same.refusal = stop.refusal;
    } else {
      same.refusal ??= stop.refusal;
    }
  }
  return out;
}

function middlewareGuards(call: CallExpression, ctx: DetectorContext, hono = false): GuardInfo[] {
  const guards: GuardInfo[] = [];
  for (const arg of call.getArguments().slice(1, -1)) {
    const name = dottedName(Node.isCallExpression(arg) ? arg.getExpression() : arg);
    if (!name) continue;
    const guard = guardFromName(name, ctx, Node.isCallExpression(arg) ? arg.getExpression() : arg);
    if (hono && guard?.basis === 'refusal' && middlewareFunction(arg)) continue; // Read by routeStops with the continuation binding.
    if (guard) guards.push({ ...guardAt(guard, call.getStartLineNumber()), how: 'middleware' });
  }
  return guards;
}

function looksLikeRouter(name: string, ctx: DetectorContext): boolean {
  return isRouter(name, ctx.locals);
}

/**
 * Whether anything after the path could be the thing that answers at it (#236).
 *
 * Generous on purpose. Every framework spells the tail differently — handler last for
 * Express and gin, handler first for Echo, an options bag in between for Fastify, an
 * array of them for anyone with a middleware list — so this asks whether *any* argument
 * past the path is a runnable thing rather than trying to pick which one. A registration
 * that is hard to read still registers something; a client call has nothing to offer.
 *
 * What is excluded is the short list of shapes that cannot run: a string, a number, an
 * object literal. That is exactly what an HTTP client's second argument is — query
 * parameters, a request body, headers — and it is why `{ _id: cannedResponseId }` is the
 * discriminator and `(_req, res) => …` is not.
 */
function handsOverAHandler(call: CallExpression, pathIndex: number): boolean {
  return call.getArguments().slice(pathIndex + 1).some(couldRun);
}

/** One argument, asked whether it could be called. */
function couldRun(arg: Node): boolean {
  // `handler satisfies RequestHandler`, `handler as any`, `(handler)` — wrappers a type
  // checker leaves behind, none of which change what is underneath.
  if (Node.isAsExpression(arg) || Node.isSatisfiesExpression(arg) || Node.isParenthesizedExpression(arg)) {
    return couldRun(arg.getExpression());
  }
  if (Node.isSpreadElement(arg)) return couldRun(arg.getExpression());
  // `router.get('/x', [requireAuth, load], show)` — Express takes arrays of handlers, and
  // an empty one is a middleware list somebody left empty rather than a handler.
  if (Node.isArrayLiteralExpression(arg)) return arg.getElements().some(couldRun);
  return (
    Node.isArrowFunction(arg) ||
    Node.isFunctionExpression(arg) ||
    Node.isIdentifier(arg) ||
    Node.isPropertyAccessExpression(arg) ||
    Node.isElementAccessExpression(arg) ||
    Node.isCallExpression(arg) ||
    Node.isAwaitExpression(arg) ||
    Node.isConditionalExpression(arg)
  );
}

function frameworkFor(name: string, ctx: DetectorContext): string | null {
  const local = ctx.locals.get(name);
  if (local?.module) {
    const match = SERVER_PACKAGES.find(({ pkg }) => pkg === local.module);
    if (match) return match.name;
  }
  if (local && /Hono/.test(local.callee)) return 'Hono';
  if (local && /express|Router/.test(local.callee)) return 'Express';
  if (local && /[Ff]astify/.test(local.callee)) return 'Fastify';
  return null;
}


// ---------------------------------------------------------------------------
// tRPC — procedures are routes without URLs
// ---------------------------------------------------------------------------

const PROCEDURE_KINDS: Record<string, { method: string; writes: boolean }> = {
  query: { method: 'QUERY', writes: false },
  mutation: { method: 'MUTATION', writes: true },
  subscription: { method: 'SUBSCRIPTION', writes: false },
};

export const trpcDetector: BoundaryDetector = {
  id: 'trpc',
  enabled: (ctx) => ctx.signals.packages.has('@trpc/server'),
  visit(node, ctx) {
    if (!Node.isPropertyAssignment(node)) return;
    const init = node.getInitializer();
    if (!init || !Node.isCallExpression(init)) return;

    const chain = dottedName(init.getExpression());
    if (!chain) return;
    const last = chain.split('.').pop() ?? '';
    const kind = PROCEDURE_KINDS[last];
    if (!kind) return;

    // `publicProcedure.query(...)` vs `protectedProcedure.mutation(...)` — the name of
    // the base procedure is how every tRPC codebase encodes its auth boundary.
    const base = chain.split('.')[0];
    if (!/procedure/i.test(base)) return;

    const name = node.getName().replace(/^['"]|['"]$/g, '');
    const guards: GuardInfo[] = /protected|private|auth|admin|signed/i.test(base)
      ? [
          {
            name: base,
            how: 'procedure',
            provider: 'tRPC',
            path: ctx.ref.relPath,
            line: node.getStartLineNumber(),
            confidence: 'certain',
          },
        ]
      : [];

    ctx.emit({
      type: 'endpoint',
      endpointKind: 'http-route',
      key: `${kind.method} ${name}`,
      name: `${name}`,
      method: kind.method,
      route: name,
      framework: 'tRPC',
      writes: kind.writes,
      guards,
      site: ctx.site(node, `${name}: ${base}.${last}(…)`),
      handlerId: ctx.enclosing(node),
    });
  },
};

function providerForGuardName(name: string, ctx: DetectorContext): string {
  return guardFromName(name, ctx)?.provider ?? 'custom';
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

function isUnder(relPath: string, dir: string): boolean {
  return relPath.startsWith(`${dir}/`);
}

/** `users/[id]/route.ts` → `route` */
function fileBase(rest: string): string {
  const file = rest.split('/').pop() ?? '';
  return file.replace(/\.[cm]?[jt]sx?$/, '');
}

/**
 * Turns an App Router directory into the URL it serves. Route groups `(marketing)`
 * and parallel slots `@modal` shape the folder tree but not the URL, which is exactly
 * the sort of thing a person cannot be expected to hold in their head.
 */
function appRoutePath(rest: string): string {
  const segments = rest.split('/').slice(0, -1);
  return `/${segments.map(routeSegment).filter((s) => s !== null).join('/')}`.replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');
}

function pagesRoutePath(rest: string): string {
  const withoutExt = rest.replace(/\.[cm]?[jt]sx?$/, '');
  const segments = withoutExt.split('/');
  if (segments[segments.length - 1] === 'index') segments.pop();
  const mapped = segments.map(routeSegment).filter((s) => s !== null);
  return `/${mapped.join('/')}`.replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');
}

/**
 * Like the Pages Router, an Expo screen file *is* the route — `cellar/[id].tsx` is the
 * screen, not a `page.tsx` inside a folder. So every segment counts, including the
 * basename, and a trailing `index` drops to its parent (`(tabs)/index` → `/`).
 */
function expoRoutePath(rest: string): string {
  const parts = rest.replace(/\.[cm]?[jt]sx?$/, '').split('/');
  if (parts[parts.length - 1] === 'index') parts.pop();
  const segs = parts.map(routeSegment).filter((s) => s !== null);
  return `/${segs.join('/')}`.replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1') || '/';
}

/** null means the segment shapes the folder tree but not the URL. */
function routeSegment(segment: string): string | null {
  if (segment === '') return null;
  if (segment.startsWith('(') && segment.endsWith(')')) return null;
  if (segment.startsWith('@')) return null;
  if (/^\[\[?\.\.\..+?\]?\]$/.test(segment)) return '*';
  const dynamic = /^\[(.+)\]$/.exec(segment);
  if (dynamic) return `:${dynamic[1]}`;
  return segment;
}

function normalizeSegment(value: string): string {
  return value.replace(/^\/+|\/+$/g, '');
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/**
 * Exported name → the declaration that defines it.
 *
 * Shared with the SvelteKit and Remix detectors, because "the file system is the router
 * and the exported names are the handlers" is one convention wearing three sets of
 * clothes.
 */
export function exportedDeclarations(sf: SourceFile): Map<string, Node> {
  const out = new Map<string, Node>();
  for (const fn of sf.getFunctions()) {
    if (fn.isExported() || fn.isDefaultExport()) out.set(fn.getName() ?? 'default', fn);
  }
  for (const decl of sf.getVariableDeclarations()) {
    if (decl.getVariableStatement()?.isExported()) out.set(decl.getName(), decl);
  }
  return out;
}

/** The declaration behind `export default` — a page's component, usually. */
export function defaultExport(sf: SourceFile): Node | undefined {
  for (const fn of sf.getFunctions()) {
    if (fn.isDefaultExport()) return fn;
  }
  const assignment = sf.getExportAssignment((node) => !node.isExportEquals());
  const expression = assignment?.getExpression();
  if (expression && Node.isIdentifier(expression)) {
    const declared = sf.getVariableDeclaration(expression.getText());
    if (declared) return declared;
  }
  return expression ?? undefined;
}

function fileHasDirective(sf: SourceFile, directive: string): boolean {
  for (const statement of sf.getStatements().slice(0, 2)) {
    if (statement.getKind() !== SyntaxKind.ExpressionStatement) continue;
    if (!Node.isExpressionStatement(statement)) continue;
    if (literalString(statement.getExpression()) === directive) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Recorded here, registered there — a helper that never calls a route method (#235)

/**
 * A class that writes its routes down in one method and hands them to a framework in
 * another.
 *
 * `parse-community/parse-server` declares its entire API this way. `PromiseRouter.route`
 * pushes `{ path, method, handler }` onto `this.routes` and calls nothing; forty lines
 * later `mountOnto(expressApp)` walks that array and does
 * `expressApp[method].call(expressApp, route.path, handler)`. Eighty-four
 * `this.route('GET', '/users', …)` call sites against six direct verb calls in `src/` —
 * so the helper *is* how that application declares its interface, and #229's rule cannot
 * see any of it, because it asks whether the helper's own body registers a route.
 *
 * ## Both halves are the evidence, and the collection is what joins them
 *
 * Neither method means anything alone. A `push` into a field proves nothing — every
 * application pushes objects into arrays — and a loop that calls `app[verb](x.path, …)`
 * proves only that *something* in that array becomes a route. Together, over the same
 * field, they say that what the first method records the second one serves. That is the
 * same shape as `MountMethodFinding` and `RouteHelperFinding`: two facts that are inert
 * apart, resolved where they meet.
 *
 * This is deliberately not the general rule the issue warns about. "A function that
 * assigns its parameters into a structure something else later registers" would read
 * every `{ method, path }` object literal in a repository as a door — and #246 found what
 * that costs, in Strapi's own admin, where dozens of outbound `fetch` configs are written
 * in exactly that shape. Requiring the replay loop, and requiring it over the same field
 * on the same class, is what keeps the answer to things somebody actually serves.
 *
 * ## The address is not in the file
 *
 * Parse Server mounts the finished router with `app.use(options.mountPath, this.app)` —
 * a deployment setting, defaulted in another file and overridable by anybody running it.
 * So `/users` is a tail and not an address, and these doors carry `prefixUnread` (#245)
 * rather than a head this repository never wrote down.
 */
function recordedRoutes(node: ClassDeclaration, ctx: DetectorContext): void {
  const replayed = replayedFields(node);
  if (replayed.size === 0) return;

  for (const method of node.getMethods()) {
    const name = method.getName();
    if (!name) continue;
    const parameters = method.getParameters().map((parameter) => parameter.getName());
    if (parameters.length === 0) continue;

    for (const call of method.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const callee = call.getExpression();
      if (!Node.isPropertyAccessExpression(callee) || callee.getName() !== 'push') continue;
      const field = thisField(callee.getExpression());
      if (!field || !replayed.has(field)) continue;

      const recorded = call.getArguments()[0];
      if (!recorded || !Node.isObjectLiteralExpression(recorded)) continue;

      // Which parameter each of the properties the replay loop reads was built from.
      const at = (property: string): ArgPosition | null => {
        const value = objectProp(recorded, property);
        if (!value || !Node.isIdentifier(value)) return null;
        const index = parameters.indexOf(value.getText());
        return index === -1 ? null : { from: 'start', index };
      };

      const pathArg = at('path');
      const verbAt = at('method');
      // Without both, the door has no address or no verb, and this tool does not print a
      // guess for either. `handler` is genuinely optional — Parse Server derives it from
      // a rest parameter, so it maps to no argument position at all.
      if (!pathArg || !verbAt) continue;

      ctx.emit({
        type: 'route-helper',
        name,
        // There is no router argument: the routes go into a field, and the framework
        // only meets them in the other method. `argAtPosition` answers `undefined` for
        // an index nobody passed, which is the honest reading of "not one of these".
        router: { from: 'start', index: -1 },
        pathArg,
        verb: { at: verbAt },
        handler: at('handler'),
        templates: ['{}'],
        headUnread: true,
        path: ctx.ref.relPath,
        line: method.getStartLineNumber(),
      });
      return;
    }
  }
}

/**
 * The fields this class replays into a framework: `this.routes.forEach(r => app[r.method](r.path, …))`.
 *
 * The loop has to read the element's *own* properties for its address, which is what
 * separates registering a recorded route from any other iteration that happens to call
 * something. A `forEach` callback and a `for…of` body are both accepted, because both
 * spellings are ordinary and neither is more evidence than the other.
 */
function replayedFields(node: ClassDeclaration): Set<string> {
  const fields = new Set<string>();

  const registers = (body: Node, element: string): boolean =>
    body.getDescendantsOfKind(SyntaxKind.CallExpression).some((call) => {
      const callee = call.getExpression();
      // `app[verb](…)`, `app.get(…)`, and `app[verb].call(app, …)` — the last is Parse
      // Server's, and the receiver shuffles the arguments along by one.
      const through = Node.isPropertyAccessExpression(callee) && callee.getName() === 'call';
      const target = through ? (callee.getExpression() as Node) : callee;
      if (!Node.isElementAccessExpression(target) && !Node.isPropertyAccessExpression(target)) return false;
      if (Node.isPropertyAccessExpression(target) && !HTTP_METHODS.includes(target.getName().toUpperCase())) return false;
      const args = through ? call.getArguments().slice(1) : call.getArguments();
      return args.some(
        (arg) =>
          Node.isPropertyAccessExpression(arg) &&
          arg.getExpression().getText() === element &&
          arg.getName() === 'path',
      );
    });

  for (const call of node.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const callee = call.getExpression();
    if (!Node.isPropertyAccessExpression(callee) || callee.getName() !== 'forEach') continue;
    const field = thisField(callee.getExpression());
    if (!field) continue;
    const callback = call.getArguments()[0];
    if (!callback || (!Node.isArrowFunction(callback) && !Node.isFunctionExpression(callback))) continue;
    const element = callback.getParameters()[0]?.getName();
    const body = callback.getBody();
    if (element && body && registers(body, element)) fields.add(field);
  }

  for (const loop of node.getDescendantsOfKind(SyntaxKind.ForOfStatement)) {
    const field = thisField(loop.getExpression());
    const binding = loop.getInitializer().getDescendantsOfKind(SyntaxKind.Identifier)[0]?.getText();
    if (field && binding && registers(loop.getStatement(), binding)) fields.add(field);
  }

  return fields;
}

/** `this.routes` → `routes`, and anything else → null. */
function thisField(node: Node): string | null {
  if (!Node.isPropertyAccessExpression(node)) return null;
  return node.getExpression().getKind() === SyntaxKind.ThisKeyword ? node.getName() : null;
}

export const recordedRouteDetector: BoundaryDetector = {
  id: 'recorded-routes',
  enabled: () => true,
  visit(node, ctx) {
    if (Node.isClassDeclaration(node)) recordedRoutes(node, ctx);
  },
};
