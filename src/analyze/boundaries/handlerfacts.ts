/**
 * @fileoverview Reads what one route handler does with the request, so the access verdict
 * can tell three kinds of door apart that look the same from the outside:
 *
 *   - `GET /me`, which reads the caller's own sign-in and hands it back to that caller —
 *     open on purpose, because it can only ever tell a visitor about themselves;
 *   - `DELETE /favorites/:userId/:id`, which takes a user id from the request and changes
 *     that user's records — the "for any user id they choose" half of a stranger sentence;
 *   - `GET /`, which answers everyone with the same fixed reply and reads nothing stored.
 *
 * Also reads the rate limiter handed to a route, if any, because "anyone can make this
 * door call a paid AI service" reads differently when the owner capped it at three calls
 * per visitor per day.
 *
 * Everything here reads syntax, follows calls into the project's own functions a few hops
 * deep, and answers "don't know" whenever a step can't be followed. None of it ever makes
 * a door checked: these facts only choose between "open on purpose", the wording of a red
 * door, and "couldn't tell".
 */
import path from 'node:path';
import { Node, SyntaxKind } from 'ts-morph';
import type { CallExpression } from 'ts-morph';
import type { CodeSite, HandlerFacts, RouteLimit } from '../../model/types.js';
import { toPosix } from '../../util/paths.js';
import { objectProp } from './ast.js';
import { projectFunction } from './stops.js';
import type { DetectorContext } from './types.js';

export type { HandlerFacts, RouteLimit };

/** Parts of the request that carry what the caller sent, as opposed to who they are. */
const INPUT_DIRECT = new Set(['params', 'query', 'body', 'files', 'file', 'queries']);
const INPUT_UNDER_REQ = new Set([
  'param', 'params', 'query', 'queries', 'json', 'parseBody', 'formData', 'valid', 'text', 'arrayBuffer', 'blob', 'body', 'files', 'file',
]);
/** Library calls that, handed the request, read what the caller sent. */
const INPUT_READER = /param|query|body|json|form|valid|parse/i;
/** Names that hold a user's id. `accountId` is left out: in money apps an account is a bank account. */
const USER_ID = /^(user_?id|uid|owner_?id|author_?id|member_?id|profile_?id|customer_?id|creator_?id)$/i;
/** The call, inside such a statement, that a user id is handed to. */
const DATA_VERB = /^(insert\w*|update\w*|delete\w*|select|from|where|values|set|eq|and|or|prepare|query|execute|find\w*|create\w*|upsert\w*|remove|destroy|aggregate|count\w*|bind|run|all|first)$/;
/** A statement that reads or changes stored rows. */
const DATA_CALL = /\.(insert\w*|update\w*|delete\w*|select|from|where|prepare|query|execute|find\w*|create\w*|upsert\w*|remove|destroy|collection|aggregate|count\w*|bind|run|all|first)\s*\(/;
/** The calls that answer a request with a body. */
const REPLY_CALL = /^(json|send|text|html|body|jsonp|sendFile|file|end|redirect)$/;

type Fn = Node;

/**
 * Reads one handler. `fn` is the function that answers the door (inline or declared
 * elsewhere). Returns null when there is nothing to read — no body, or no parameter to
 * carry the request.
 */
export function readHandler(fn: Fn, ctx: DetectorContext): HandlerFacts | null {
  const params = paramNames(fn);
  // `async () => ({ ok: true })` takes nothing from the request at all.
  if (params.length === 0) {
    const facts: HandlerFacts = { input: 'none' };
    if (fixedReply(fn, new Set())) facts.fixedReply = true;
    return facts;
  }
  // Express and Fastify hand the response second; Hono and Koa hand one context object.
  const request = new Set(params.slice(0, 1));
  const input = inputOf(fn, request, 0);
  const facts: HandlerFacts = { input };
  const owner = ownerKey(fn, request, null, 0);
  if (owner) {
    const writes = /\.(insert|update|delete|upsert|create|remove|destroy|set|values|run|save|replace)\w*\s*\(|\b(INSERT|UPDATE|DELETE)\b/.test(owner.at.getText());
    facts.owner = { name: owner.name, table: owner.table, writes, site: siteOf(owner.at, ctx) };
  }
  const library = handsOffTo(fn, request);
  if (library) facts.handsOff = library;
  if (input === 'none') {
    const self = selfOnlyReply(fn, new Set(params));
    if (self) facts.selfOnly = siteOf(self, ctx);
    if (fixedReply(fn, new Set(params))) facts.fixedReply = true;
  }
  return facts;
}

/** A receipt for a line anywhere in the project, with its path as the repo spells it. */
function siteOf(node: Node, ctx: DetectorContext): CodeSite {
  return {
    path: toPosix(path.relative(ctx.project.root, node.getSourceFile().getFilePath())),
    line: node.getStartLineNumber(),
    nodeId: null,
    snippet: node.getText().split('\n')[0].trim().slice(0, 80),
  };
}

/**
 * The rate limiters among the middleware handed to a route, with how many calls each
 * lets one visitor make in a day when that can be worked out from its settings.
 */
export function routeLimits(middleware: Node[], ctx: DetectorContext): RouteLimit[] {
  const out: RouteLimit[] = [];
  for (const arg of middleware) {
    const call = limiterCall(arg);
    if (!call) continue;
    const options = call.getArguments()[0];
    const windowMs = numberOf(objectProp(options, 'windowMs')) ?? numberOf(objectProp(options, 'duration'));
    const max = numberOf(objectProp(options, 'max')) ?? numberOf(objectProp(options, 'limit')) ?? numberOf(objectProp(options, 'points'));
    const perDay = windowMs && max !== null && windowMs > 0 ? Math.round(max * (86_400_000 / windowMs)) : null;
    out.push({ name: arg.getText().slice(0, 40), perDay, site: siteOf(call, ctx) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Request input
// ---------------------------------------------------------------------------

function paramNames(fn: Fn): string[] {
  if (!('getParameters' in fn)) return [];
  return (fn as unknown as { getParameters(): Node[] }).getParameters().map((p) => {
    const name = (p as unknown as { getNameNode(): Node }).getNameNode();
    return Node.isIdentifier(name) ? name.getText() : '';
  });
}

/** `req.body.userId` → ['req', 'body', 'userId']; null when not a plain chain. */
function chainOf(node: Node): string[] | null {
  if (Node.isIdentifier(node)) return [node.getText()];
  if (Node.isPropertyAccessExpression(node)) {
    const left = chainOf(node.getExpression());
    return left ? [...left, node.getName()] : null;
  }
  if (Node.isCallExpression(node)) return chainOf(node.getExpression());
  if (Node.isAwaitExpression(node) || Node.isParenthesizedExpression(node) || Node.isNonNullExpression(node) || Node.isAsExpression(node)) {
    return chainOf(node.getExpression());
  }
  return null;
}

/** Whether a property access reads what the caller sent: `req.params`, `c.req.json()`, `ctx.request.body`. */
function isInputAccess(chain: string[], request: Set<string>): boolean {
  if (chain.length < 2 || !request.has(chain[0])) return false;
  if (INPUT_DIRECT.has(chain[1])) return true;
  return (chain[1] === 'req' || chain[1] === 'request') && chain.length >= 3 && INPUT_UNDER_REQ.has(chain[2]);
}

function inputOf(fn: Fn, request: Set<string>, depth: number): 'none' | 'some' | 'unknown' {
  let result: 'none' | 'some' | 'unknown' = 'none';
  for (const access of fn.getDescendantsOfKind(SyntaxKind.PropertyAccessExpression)) {
    if (Node.isPropertyAccessExpression(access.getParent())) continue; // only the outermost of a chain
    // `ctx.body = …` is Koa's reply, not something the caller sent.
    const parent = access.getParent();
    if (Node.isBinaryExpression(parent) && parent.getLeft() === access && parent.getOperatorToken().getKind() === SyntaxKind.EqualsToken) continue;
    const chain = chainOf(access);
    if (chain && isInputAccess(chain, request)) return 'some';
  }
  // `const { body } = req`
  for (const decl of fn.getDescendantsOfKind(SyntaxKind.VariableDeclaration)) {
    const init = decl.getInitializer();
    const name = decl.getNameNode();
    if (!init || !Node.isIdentifier(init) || !request.has(init.getText()) || !Node.isObjectBindingPattern(name)) continue;
    for (const element of name.getElements()) {
      const key = element.getPropertyNameNode()?.getText() ?? element.getName();
      if (INPUT_DIRECT.has(key) || key === 'req' || key === 'request') return 'some';
    }
  }
  // The request handed on to another function.
  for (const call of fn.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const args = call.getArguments();
    const index = args.findIndex((a) => Node.isIdentifier(a) && request.has(a.getText()));
    if (index < 0) continue;
    const callee = call.getExpression();
    const name = Node.isPropertyAccessExpression(callee) ? callee.getName() : callee.getText();
    const target = projectFunction(callee);
    if (!target) {
      if (INPUT_READER.test(name)) return 'some';
      continue; // getCookie(c), auth.api.getSession(…): who is calling, not what they sent
    }
    if (target === fn) continue;
    if (depth >= 3) {
      result = 'unknown';
      continue;
    }
    const inner = paramNames(target)[index];
    if (!inner) {
      result = 'unknown';
      continue;
    }
    const nested = inputOf(target, new Set([inner]), depth + 1);
    if (nested === 'some') return 'some';
    if (nested === 'unknown') result = 'unknown';
  }
  return result;
}

// ---------------------------------------------------------------------------
// A user id from the request reaching a database call
// ---------------------------------------------------------------------------

function ownerKey(
  fn: Fn,
  request: Set<string>,
  carried: { local: string; name: string } | null,
  depth: number,
): { name: string; table: string | null; at: Node } | null {
  // Locals holding what the caller sent, in the order they are declared.
  const tainted = new Set<string>(carried ? [carried.local] : []);
  const ids = new Map<string, string>(carried ? [[carried.local, carried.name]] : []);
  const fromInput = (node: Node): boolean => {
    const nodes = [node, ...node.getDescendants()];
    return nodes.some((n) => {
      if (Node.isIdentifier(n) && isValueUse(n) && tainted.has(n.getText())) return true;
      if (Node.isPropertyAccessExpression(n)) {
        const chain = chainOf(n);
        return chain !== null && isInputAccess(chain, request);
      }
      return false;
    });
  };
  for (const decl of fn.getDescendantsOfKind(SyntaxKind.VariableDeclaration)) {
    const init = decl.getInitializer();
    if (!init || !fromInput(init)) continue;
    const name = decl.getNameNode();
    if (Node.isIdentifier(name)) {
      tainted.add(name.getText());
      if (USER_ID.test(name.getText())) ids.set(name.getText(), name.getText());
      // `c.req.param('userId')`
      const literal = init.getDescendantsOfKind(SyntaxKind.StringLiteral).find((s) => USER_ID.test(s.getLiteralValue()));
      if (literal) ids.set(name.getText(), literal.getLiteralValue());
    } else {
      for (const element of name.getDescendantsOfKind(SyntaxKind.BindingElement)) {
        const local = element.getName();
        const key = element.getPropertyNameNode()?.getText() ?? local;
        tainted.add(local);
        if (USER_ID.test(key) || USER_ID.test(local)) ids.set(local, USER_ID.test(key) ? key : local);
      }
    }
  }

  // Every place a user id from the request is used.
  const uses: { node: Node; name: string }[] = [];
  for (const id of fn.getDescendantsOfKind(SyntaxKind.Identifier)) {
    const name = ids.get(id.getText());
    if (!name) continue;
    const parent = id.getParent();
    if (Node.isBindingElement(parent) || Node.isVariableDeclaration(parent) || Node.isParameterDeclaration(parent)) continue;
    if (Node.isPropertyAccessExpression(parent) && parent.getNameNode() === id) continue;
    uses.push({ node: id, name });
  }
  for (const access of fn.getDescendantsOfKind(SyntaxKind.PropertyAccessExpression)) {
    if (!USER_ID.test(access.getName())) continue;
    const chain = chainOf(access);
    if (!chain) continue;
    const base = chain.slice(0, -1);
    if (isInputAccess(base, request) || (base.length === 1 && tainted.has(base[0]))) uses.push({ node: access, name: access.getName() });
  }

  for (const use of uses) {
    const statement = use.node.getFirstAncestor((a) => Node.isStatement(a) && !Node.isBlock(a));
    // Handed to a database call — `.where(eq(favorite.userId, userId))`, `.values({ userId })`,
    // `.bind(userId)` — in a statement that reads or writes rows.
    const handedToData = use.node.getAncestors().some((a) => {
      if (!Node.isCallExpression(a) || (statement && !a.getAncestors().includes(statement))) return false;
      const callee = a.getExpression();
      const name = Node.isPropertyAccessExpression(callee) ? callee.getName() : Node.isIdentifier(callee) ? callee.getText() : '';
      return DATA_VERB.test(name);
    });
    if (statement && handedToData && DATA_CALL.test(statement.getText())) {
      return { name: use.name, table: tableOf(statement), at: statement };
    }
    if (depth >= 2) continue;
    // Handed to one of the project's functions: follow the argument into it.
    const call = use.node.getParent();
    if (call && Node.isCallExpression(call)) {
      const index = call.getArguments().indexOf(use.node);
      const target = projectFunction(call.getExpression());
      const inner = target ? paramNames(target)[index] : undefined;
      if (target && inner && target !== fn) {
        const found = ownerKey(target, new Set(), { local: inner, name: use.name }, depth + 1);
        if (found) return found;
      }
    }
  }
  return null;
}

/** The table a data statement names: `insert(favorite)`, `.from('notes')`, `prisma.note`, or the SQL. */
function tableOf(statement: Node): string | null {
  const text = statement.getText();
  const call = /\.(?:insert|update|delete|from|into)\(\s*['"`]?(\w+)['"`]?\s*\)/.exec(text);
  if (call) return call[1];
  const sql = /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM|FROM)\s+["`]?(\w+)/i.exec(text);
  if (sql) return sql[1];
  const prisma = /\b(?:prisma|db)\.(\w+)\.(?:find|create|update|delete|upsert|count)\w*\(/.exec(text);
  if (prisma) return prisma[1];
  const collection = /\.collection\(\s*['"`](\w+)['"`]/.exec(text);
  return collection ? collection[1] : null;
}

// ---------------------------------------------------------------------------
// Answers only about the caller / answers everyone the same
// ---------------------------------------------------------------------------

/** The arguments of every reply the handler sends, and `return x` for frameworks that answer with a return. */
function replies(fn: Fn, params: Set<string>): Node[] | null {
  const out: Node[] = [];
  for (const call of fn.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const chain = chainOf(call.getExpression());
    if (!chain || !params.has(chain[0]) || !REPLY_CALL.test(chain[chain.length - 1])) continue;
    if (!isInsideOnly(call, fn)) continue;
    out.push(...call.getArguments());
  }
  for (const ret of fn.getDescendantsOfKind(SyntaxKind.ReturnStatement)) {
    if (!isInsideOnly(ret, fn)) continue;
    const value = ret.getExpression();
    if (!value) continue;
    // `return c.json(…)` is already counted; `return x` is the reply itself (Fastify, Koa).
    if (Node.isCallExpression(value)) {
      const chain = chainOf(value.getExpression());
      if (chain && params.has(chain[0])) continue;
    }
    out.push(value);
  }
  // `ctx.body = x` (Koa)
  for (const assign of fn.getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
    if (assign.getOperatorToken().getKind() !== SyntaxKind.EqualsToken) continue;
    const chain = chainOf(assign.getLeft());
    if (chain && chain.length === 2 && params.has(chain[0]) && chain[1] === 'body') out.push(assign.getRight());
  }
  if (Node.isArrowFunction(fn)) {
    const body = fn.getBody();
    if (!Node.isBlock(body)) {
      const chain = Node.isCallExpression(body) ? chainOf(body.getExpression()) : null;
      if (!(chain && params.has(chain[0]))) out.push(body);
    }
  }
  return out.length > 0 ? out : null;
}

function isFunctionNode(node: Node): boolean {
  return Node.isArrowFunction(node) || Node.isFunctionExpression(node) || Node.isFunctionDeclaration(node) || Node.isMethodDeclaration(node);
}

/** Whether `node` belongs to `fn` itself rather than to a function nested inside it. */
function isInsideOnly(node: Node, fn: Fn): boolean {
  return node.getFirstAncestor(isFunctionNode) === fn;
}

/**
 * `const p = await currentPerson(c); return c.json({ person: p ? toPerson(p) : null })`:
 * every name in the reply is what reading the caller's own sign-in gave back. Returns the
 * reply's line, or null.
 */
function selfOnlyReply(fn: Fn, params: Set<string>): Node | null {
  const identity = new Set<string>();
  for (const decl of fn.getDescendantsOfKind(SyntaxKind.VariableDeclaration)) {
    if (!isInsideOnly(decl, fn)) continue;
    const init = decl.getInitializer();
    const name = decl.getNameNode();
    if (!init) continue;
    const readsCaller = readsWhoIsCalling(init, params);
    const derived = [init, ...init.getDescendants()].some((n) => Node.isIdentifier(n) && isValueUse(n) && identity.has(n.getText()));
    if (!readsCaller && !derived) continue;
    if (Node.isIdentifier(name)) identity.add(name.getText());
    else for (const element of name.getDescendantsOfKind(SyntaxKind.BindingElement)) identity.add(element.getName());
  }
  if (identity.size === 0) return null;
  const out = replies(fn, params);
  if (!out) return null;
  let usesIdentity = false;
  for (const reply of out) {
    for (const id of [reply, ...reply.getDescendants()]) {
      if (!Node.isIdentifier(id)) continue;
      const parent = id.getParent();
      // Property names and called functions are not values.
      if (Node.isPropertyAccessExpression(parent) && parent.getNameNode() === id) continue;
      if (Node.isPropertyAssignment(parent) && parent.getNameNode() === id) continue;
      if (Node.isCallExpression(parent) && parent.getExpression() === id) continue;
      const text = id.getText();
      if (identity.has(text)) {
        usesIdentity = true;
        continue;
      }
      if (['undefined', 'null', 'true', 'false'].includes(text)) continue;
      if (params.has(text) && Node.isPropertyAccessExpression(parent)) {
        // `req.user`, `c.get('user')`, `res.locals.user` — who is calling, read directly.
        const chain = chainOf(parent);
        if (chain && isIdentityChain(chain)) {
          usesIdentity = true;
          continue;
        }
      }
      return null;
    }
  }
  return usesIdentity ? out[0] : null;
}

/**
 * Whether an identifier stands for a variable's value here, rather than being the name of
 * a property — `user` in `db.user.findMany()` or `{ user: 1 }` is not the variable `user`.
 */
function isValueUse(id: Node): boolean {
  const parent = id.getParent();
  if (Node.isPropertyAccessExpression(parent) && parent.getNameNode() === id) return false;
  if (Node.isPropertyAssignment(parent) && parent.getNameNode() === id) return false;
  return true;
}

/** `currentPerson(c)`, `getSession({ headers: c.req.raw.headers })`, `req.user`, `c.get('user')`. */
function readsWhoIsCalling(init: Node, params: Set<string>): boolean {
  const nodes = [init, ...init.getDescendants()];
  for (const n of nodes) {
    if (Node.isCallExpression(n)) {
      const callee = chainOf(n.getExpression());
      // `c.get('user')`, `c.var.user`
      if (callee && params.has(callee[0]) && (callee[1] === 'get' || callee[1] === 'var')) return true;
      if (n.getArguments().some((a) => (Node.isIdentifier(a) && params.has(a.getText())) || headersOf(a, params))) return true;
    }
    if (Node.isPropertyAccessExpression(n)) {
      const chain = chainOf(n);
      if (chain && params.has(chain[0]) && isIdentityChain(chain)) return true;
    }
  }
  return false;
}

function isIdentityChain(chain: string[]): boolean {
  return /^(user|session|auth|person|me|viewer|account|identity|principal|claims|locals|state|var|get)$/.test(chain[1] ?? '');
}

function headersOf(node: Node, params: Set<string>): boolean {
  return [node, ...node.getDescendants()].some((n) => {
    if (!Node.isPropertyAccessExpression(n)) return false;
    const chain = chainOf(n);
    return chain !== null && params.has(chain[0]) && chain.includes('headers');
  });
}

/**
 * `(c) => auth.handler(c.req.raw)`: the whole handler passes the raw request on to a
 * library's own request handler — Better Auth's documented way of mounting itself. Returns
 * what it was handed to, or null.
 */
function handsOffTo(fn: Fn, request: Set<string>): string | null {
  let expr: Node | undefined;
  if (Node.isArrowFunction(fn) && !Node.isBlock(fn.getBody())) expr = fn.getBody();
  else {
    const body = (fn as unknown as { getBody?(): Node | undefined }).getBody?.();
    const statements = body && Node.isBlock(body) ? body.getStatements() : [];
    if (statements.length === 1 && Node.isReturnStatement(statements[0])) expr = statements[0].getExpression();
  }
  while (expr && (Node.isAwaitExpression(expr) || Node.isParenthesizedExpression(expr))) expr = expr.getExpression();
  if (!expr || !Node.isCallExpression(expr)) return null;
  const callee = expr.getExpression();
  const name = Node.isPropertyAccessExpression(callee) ? callee.getName() : callee.getText();
  if (!/^(handler|toNodeHandler|toWebHandler|handle)$/.test(name)) return null;
  const passesRequest = expr.getArguments().some((a) => {
    const chain = chainOf(a);
    return chain !== null && request.has(chain[0]);
  });
  return passesRequest ? callee.getText().slice(0, 60) : null;
}

/** Every reply is a literal (or a fixed file), and the handler calls none of the project's functions. */
function fixedReply(fn: Fn, params: Set<string>): boolean {
  const out = replies(fn, params);
  if (!out) return false;
  // Every call in it has to be the reply itself (`c.text(…)`, `res.status(200).json(…)`),
  // `next()`, or a look at the address (`req.path.startsWith('/api')`). Anything else — a
  // library call like `db.prepare(…).run()`, which needs no `await` — could be doing work.
  for (const call of fn.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    if (Node.isAwaitExpression(call.getParent())) return false;
    const chain = chainOf(call.getExpression());
    if (!chain) return false;
    if (chain.length === 1 && chain[0] === 'next') continue;
    if (!params.has(chain[0]) || chain.includes('env') || chain.includes('var') || chain.includes('get')) return false;
    if (!/^(json|send|text|html|body|jsonp|sendFile|file|end|redirect|status|set|header|type|code|startsWith|endsWith|includes)$/.test(chain[chain.length - 1])) return false;
  }
  return out.every((reply) => isLiteral(reply) || isFixedFile(reply));
}

function isLiteral(node: Node): boolean {
  if (Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node) || Node.isNumericLiteral(node)) return true;
  const kind = node.getKind();
  if (kind === SyntaxKind.TrueKeyword || kind === SyntaxKind.FalseKeyword || kind === SyntaxKind.NullKeyword) return true;
  if (Node.isArrayLiteralExpression(node)) return node.getElements().every(isLiteral);
  if (Node.isObjectLiteralExpression(node)) {
    return node.getProperties().every((p) => Node.isPropertyAssignment(p) && !Node.isComputedPropertyName(p.getNameNode()) && isLiteral(p.getInitializerOrThrow()));
  }
  if (Node.isParenthesizedExpression(node) || Node.isAsExpression(node)) return isLiteral(node.getExpression());
  return false;
}

/** `res.sendFile(webIndex)` with `webIndex` a module-level constant: the same file for everyone. */
function isFixedFile(node: Node): boolean {
  if (!Node.isIdentifier(node)) return false;
  const call = node.getParent();
  if (!call || !Node.isCallExpression(call)) return false;
  const chain = chainOf(call.getExpression());
  if (!chain || !/^(sendFile|file)$/.test(chain[chain.length - 1])) return false;
  return node.getDefinitionNodes().some((d) =>
    Node.isVariableDeclaration(d) && d.getParent()?.getParent()?.getParent() === d.getSourceFile() && d.getVariableStatement()?.getDeclarationKind() === 'const');
}

// ---------------------------------------------------------------------------
// Rate limiters
// ---------------------------------------------------------------------------

const LIMITER = /rate-?limit|limiter|slowDown|throttle/i;

function limiterCall(arg: Node): CallExpression | null {
  let node: Node | undefined = arg;
  if (Node.isIdentifier(node)) {
    const decl = node.getDefinitionNodes().find((d) => Node.isVariableDeclaration(d));
    node = decl && Node.isVariableDeclaration(decl) ? decl.getInitializer() : undefined;
  }
  if (!node || !Node.isCallExpression(node)) return null;
  const callee = node.getExpression().getText();
  return LIMITER.test(callee) ? node : null;
}

/** A number written as arithmetic on literals: `60 * 60 * 1000`. Null for anything else. */
function numberOf(node: Node | undefined): number | null {
  if (!node) return null;
  if (Node.isNumericLiteral(node)) return Number(node.getLiteralValue());
  if (Node.isParenthesizedExpression(node)) return numberOf(node.getExpression());
  if (Node.isBinaryExpression(node)) {
    const a = numberOf(node.getLeft());
    const b = numberOf(node.getRight());
    if (a === null || b === null) return null;
    switch (node.getOperatorToken().getKind()) {
      case SyntaxKind.AsteriskToken: return a * b;
      case SyntaxKind.PlusToken: return a + b;
      case SyntaxKind.MinusToken: return a - b;
      case SyntaxKind.SlashToken: return b === 0 ? null : a / b;
      default: return null;
    }
  }
  return null;
}

/**
 * What two registrations of the same door agree on. A fact that holds for only one of
 * them is dropped — the door is whichever one a stranger happens to reach — and a request
 * that one of them reads counts as read.
 */
export function mergeFacts(a: HandlerFacts | undefined, b: HandlerFacts | undefined): HandlerFacts | undefined {
  if (!a || !b) return undefined;
  const input = a.input === 'some' || b.input === 'some' ? 'some' : a.input === 'unknown' || b.input === 'unknown' ? 'unknown' : 'none';
  return {
    input,
    ...(a.owner ?? b.owner ? { owner: a.owner ?? b.owner } : {}),
    ...(input === 'none' && a.selfOnly && b.selfOnly ? { selfOnly: a.selfOnly } : {}),
    ...(input === 'none' && a.fixedReply && b.fixedReply ? { fixedReply: true } : {}),
    ...(a.handsOff && b.handsOff ? { handsOff: a.handsOff } : {}),
  };
}
