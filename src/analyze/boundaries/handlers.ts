/**
 * @fileoverview Finds the function that actually answers a route, so what a door does can
 * be told apart from what the rest of its file does.
 *
 * Most agent-written servers answer each address with a function written right there in
 * the registration: `app.post('/notes', async (c) => { … })`. That function has no name,
 * so until now it was not a box on the map, and everything it did — the table it writes,
 * the paid service it calls — was credited to the whole file (or the setup function) it
 * sat in. A file registering twenty doors made all twenty look alike, and App Atlas could
 * never say "this door, and nothing stops a stranger".
 *
 * Two halves, run at two different moments:
 *
 *   - While the TypeScript reader lists a file's functions, `inlineRouteHandlers` picks out
 *     every function handed to a route registration and gives it a box of its own, named
 *     after the door (`POST /notes handler`). Because the box exists from the start, every
 *     call, store write and service call written inside it lands on it by itself.
 *   - When the route reader records a door, `pinnedHandler` points the door at that box —
 *     or, for `app.post('/notes', createNote)`, at `createNote` itself, wherever it is
 *     declared — and says whether it managed to.
 *
 * Both read syntax only and both lean towards "not pinned": a door left pointing at its
 * file is never called open, so a miss here costs a "couldn't tell", never a false alarm.
 */
import { Node, SyntaxKind } from 'ts-morph';
import type { ArrowFunction, CallExpression, FunctionExpression, SourceFile } from 'ts-morph';
import { literalString, objectProp } from './ast.js';
import { honoOpenApiRoute, honoRouter } from './hono.js';
import { projectFunction } from './stops.js';
import type { DetectorContext } from './types.js';

/** The method names a router registers a door with. `on` is Hono's "these methods, this path". */
const ROUTE_VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'all', 'on']);

/** Names people give the thing they hang routes off — the same list the route reader uses. */
const ROUTER_NAMES = /^(app|router|server|api|fastify|hono|koa|instance|r)$/i;

/** What a router is built by: `new Hono()`, `express.Router()`, `Fastify()`, `new Router()`. */
const ROUTER_CALLEE = /express|Router|Hono|Fastify|fastify|Koa|Server/;

/**
 * Wrappers that only turn a thrown error into a 500 — `asyncHandler(async (req, res) => …)`.
 * The function inside is the handler. A wrapper named like anything else (`withAuth(…)`,
 * `cached(…)`) may decide who gets in or answer on its own, so the function inside it is
 * not treated as the whole story.
 */
const ERROR_WRAPPER = /^(async\w*|\w*Async|catch\w*|\w*Catch|tryCatch|wrap\w*|\w*Wrap(per)?|\w*ErrorHandler|handleErrors?)$/i;
const CHECK_WORDS = /auth|session|user|guard|protect|verify|require|assert|check|permission|role|admin|token|log(ged)?-?in|sign|access|owner|member|tenant|rate|limit|cache/i;

/** One function handed to a route registration, and the name its box gets. */
export interface InlineHandler {
  fn: ArrowFunction | FunctionExpression;
  /** `POST /notes handler` — the door as written in this file, which is what a reader is looking for. */
  name: string;
}

/**
 * Every function written inline in a route registration in this file, named after its
 * door. Runs while the file's functions are listed, before anything else reads the file,
 * so that the handler is a box of its own by the time calls and data access are traced.
 *
 * Only the shapes the route reader understands are picked: `x.get('/path', …, fn)` on
 * something that looks like a router, Koa's `router.get('name', '/path', fn)`, Hono's
 * chained Hono registrations (including OpenAPI), and Fastify's `x.route({ url, handler: fn })`.
 */
export function inlineRouteHandlers(sf: SourceFile): InlineHandler[] {
  const routers = routerLocals(sf);
  const out: InlineHandler[] = [];
  for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const callee = call.getExpression();
    if (!Node.isPropertyAccessExpression(callee)) continue;
    const verb = callee.getName();
    const receiver = callee.getExpression();
    if (verb === 'openapi') {
      if (!honoRouter(receiver)?.openapi) continue;
      const [config, handler] = call.getArguments();
      const fn = inlineFunction(handler);
      const route = honoOpenApiRoute(config);
      if (fn && route) out.push({ fn, name: `${route.method} ${route.path} handler` });
      continue;
    }
    const familiar = Node.isIdentifier(receiver) && (ROUTER_NAMES.test(receiver.getText()) || routers.has(receiver.getText()));
    if (!familiar && !(ROUTE_VERBS.has(verb) && honoRouter(receiver))) continue;

    if (verb === 'route') {
      const config = call.getArguments()[0];
      const fn = inlineFunction(objectProp(config, 'handler'));
      const url = objectProp(config, 'url') ?? objectProp(config, 'path');
      if (!fn || !url) continue;
      const method = literalString(objectProp(config, 'method'))?.toUpperCase() ?? 'ANY';
      out.push({ fn, name: `${method} ${addressText(url)} handler` });
      continue;
    }
    if (!ROUTE_VERBS.has(verb)) continue;

    const args = call.getArguments();
    let pathIndex = 0;
    let method = verb === 'all' ? 'ANY' : verb.toUpperCase();
    if (verb === 'on') {
      // `app.on(['GET', 'POST'], '/api/auth/*', handler)` or `app.on('PURGE', '/cache', handler)`.
      const methods = args[0];
      const list = methods && Node.isArrayLiteralExpression(methods)
        ? methods.getElements().map((el) => literalString(el))
        : [literalString(methods)];
      if (list.length === 0 || list.some((m) => m === null)) continue;
      method = (list as string[]).map((m) => m.toUpperCase()).join('|');
      pathIndex = 1;
    } else if (literalString(args[1]) !== null && literalString(args[0]) !== null) {
      pathIndex = 1; // Koa's named route: `router.get('user', '/users/:id', handler)`.
    }
    const pathArg = args[pathIndex];
    if (!pathArg || !looksLikeAddress(pathArg)) continue;
    if (args.length < pathIndex + 2) continue;
    const fn = inlineFunction(args[args.length - 1]);
    if (!fn) continue;
    out.push({ fn, name: `${method} ${addressText(pathArg)} handler` });
  }
  return out;
}

/**
 * Where the door a route reader just found is answered, and whether that is the handler
 * itself or only the place it was registered.
 *
 * `handler` is the last argument of the registration (or Fastify's `handler:`):
 *   - an inline function with a box of its own → that box;
 *   - an inline function inside an error-only wrapper (`asyncHandler(…)`) → the same;
 *   - a name declared in this project (`createNote`, `notes.create`) → that function,
 *     even in another file;
 *   - anything else → the scope the registration sits in, marked as only that.
 */
export function pinnedHandler(
  handler: Node | undefined,
  call: CallExpression,
  ctx: DetectorContext,
): { handlerId: string; handlerIsScope: boolean } {
  const scope = ctx.enclosing(call);
  const unpinned = { handlerId: scope, handlerIsScope: true };
  if (!handler) return unpinned;
  const fn = inlineFunction(handler);
  if (fn) {
    const own = ctx.enclosing(fn);
    // The box exists only when the function was registered as one; otherwise `enclosing`
    // walks past it to the same scope the registration is in.
    return own !== scope && !own.startsWith('file:') ? { handlerId: own, handlerIsScope: false } : unpinned;
  }
  const target = unwrap(handler);
  if (!Node.isIdentifier(target) && !Node.isPropertyAccessExpression(target)) return unpinned;
  const declared = projectFunction(target);
  if (!declared || !ctx.declaredId) return unpinned;
  const id = ctx.declaredId(declared);
  return id && !id.startsWith('file:') ? { handlerId: id, handlerIsScope: false } : unpinned;
}

/** The inline function a handler argument is, looking through an error-only wrapper. */
export function inlineFunction(node: Node | undefined): ArrowFunction | FunctionExpression | null {
  if (!node) return null;
  const target = unwrap(node);
  if (Node.isArrowFunction(target) || Node.isFunctionExpression(target)) return target;
  if (Node.isCallExpression(target)) {
    const callee = target.getExpression();
    const name = Node.isIdentifier(callee) ? callee.getText() : Node.isPropertyAccessExpression(callee) ? callee.getName() : null;
    if (!name || CHECK_WORDS.test(name)) return null;
    if (!ERROR_WRAPPER.test(name) && !passesThrough(callee)) return null;
    const inner = target.getArguments().map(unwrap).filter((a) => Node.isArrowFunction(a) || Node.isFunctionExpression(a));
    return inner.length === 1 ? (inner[0] as ArrowFunction | FunctionExpression) : null;
  }
  return null;
}

const passThrough = new WeakMap<Node, boolean>();

/**
 * A wrapper the project wrote that only runs the function it is given and forwards its
 * errors — `const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next)`.
 * Read rather than trusted by name: it must call what it was given, stay short, and call
 * nothing else that could answer the request or turn the caller away.
 */
function passesThrough(callee: Node): boolean {
  const wrapper = projectFunction(callee);
  if (!wrapper) return false;
  const known = passThrough.get(wrapper);
  if (known !== undefined) return known;
  let ok = false;
  const params = (wrapper as unknown as { getParameters?(): { getName(): string }[] }).getParameters?.() ?? [];
  const given = params[0]?.getName();
  const text = wrapper.getText();
  if (given && text.length < 600 && !/\b(401|403|status|redirect|throw|auth|session|token|user|role|send|json|end)\b/i.test(text)) {
    const calls = wrapper.getDescendantsOfKind(SyntaxKind.CallExpression).map((c) => c.getExpression().getText());
    ok = calls.includes(given) && calls.every((c) => c === given || /^(Promise\.resolve|next|.*\.(catch|then))$/.test(c) || /\)\.(catch|then)$/.test(c));
  }
  passThrough.set(wrapper, ok);
  return ok;
}

function unwrap(node: Node): Node {
  let target = node;
  while (Node.isAsExpression(target) || Node.isSatisfiesExpression(target) || Node.isParenthesizedExpression(target)) {
    target = target.getExpression();
  }
  return target;
}

/** A path argument: a string, or a constant that might hold one (`AUTH_ROUTES.login`). */
function looksLikeAddress(node: Node): boolean {
  const literal = literalString(node);
  if (literal !== null) return literal.length > 0;
  return Node.isIdentifier(node) || Node.isPropertyAccessExpression(node) || Node.isTemplateExpression(node);
}

function addressText(node: Node): string {
  return literalString(node) ?? node.getText().replace(/\s+/g, ' ');
}

/** Names in this file that hold a router: `const notes = new Hono()`, `const r = express.Router()`. */
function routerLocals(sf: SourceFile): Set<string> {
  const out = new Set<string>();
  for (const decl of sf.getDescendantsOfKind(SyntaxKind.VariableDeclaration)) {
    const init = decl.getInitializer();
    if (!init) continue;
    const head = Node.isNewExpression(init) || Node.isCallExpression(init) ? init.getExpression().getText() : null;
    if (head && ROUTER_CALLEE.test(head)) out.add(decl.getName());
  }
  // Fastify plugins and route modules receive the router as a parameter:
  // `export default async function routes(fastify) { fastify.get(…) }`, `(app: Hono) => …`.
  for (const param of sf.getDescendantsOfKind(SyntaxKind.Parameter)) {
    const type = param.getTypeNode()?.getText() ?? '';
    if (ROUTER_CALLEE.test(type) || /Instance|Router|App/.test(type)) out.add(param.getName());
  }
  return out;
}

/**
 * Whether a middleware the project wrote only passes every request on — logs, times, sets
 * a header, then `next()` — as opposed to something that could answer a request itself
 * or decide who it is from.
 *
 * Asked of a `use(…)` step that the gate reader could not classify. Such a step runs in
 * front of every door registered after it, and if it can answer on its own (a reply, a
 * `throw`, `next(err)`, the response handed to a helper) or attaches who is calling
 * (`req.user = …`, `c.set('user', …)`), then nothing behind it can be called open: the
 * walk from the door has a step in it App Atlas did not read.
 */
export function transparentMiddleware(fn: Node): boolean {
  const params = ((fn as unknown as { getParameters?(): { getName(): string }[] }).getParameters?.() ?? []).map((p) => p.getName());
  // `(err, req, res, next)` only runs once something has already gone wrong.
  if (params.length === 4) return true;
  const text = fn.getText();
  if (/\bthrow\b|new\s+Response\s*\(/.test(text)) return false;
  for (const call of fn.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const callee = call.getExpression();
    const name = Node.isPropertyAccessExpression(callee) ? callee.getName() : callee.getText();
    const root = callee.getText().split(/[.(]/)[0];
    // `next(err)` answers with that error.
    if (name === 'next' && call.getArguments().length > 0) return false;
    // `res.status(…)`, `c.json(…)`, `reply.code(…)`, `c.set('user', …)`
    if (params.includes(root) && /^(status|sendStatus|json|send|end|text|html|redirect|code|body|render|sendFile|notFound)$/.test(name)) return false;
    if (params.includes(root) && name === 'set' && /user|session|auth|account|person|member|claims/i.test(call.getArguments()[0]?.getText() ?? '')) return false;
    // The request or response handed to one of the project's functions.
    if (call.getArguments().some((a) => Node.isIdentifier(a) && params.slice(0, 2).includes(a.getText())) && projectFunction(callee)) return false;
  }
  // `req.user = …`, `res.locals.user = …`, `ctx.state.user = …`
  for (const assign of fn.getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
    if (assign.getOperatorToken().getKind() !== SyntaxKind.EqualsToken) continue;
    const left = assign.getLeft().getText();
    if (params.some((p) => left.startsWith(`${p}.`))) return false;
  }
  return true;
}
