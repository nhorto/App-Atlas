/**
 * @fileoverview The stop-the-caller rule: does the code in front of a door turn away
 * somebody who has no identity or token, before the door does its real work?
 *
 * This is what "checked" means everywhere in App Atlas. A check is code that *stops*
 * the caller — it throws, answers 401 or 403, redirects to the sign-in page — and the
 * evidence is that code, never the name of the function holding it. `requireAgent(c)`
 * is a check because it ends in `throw new HttpError(401, …)`; `currentPerson(c)` is
 * not, because it returns `null` for a stranger and lets the handler carry on.
 *
 * Three questions are answered here, all on the syntax tree:
 *
 *   - `stopAtTop`   — a route handler: does a call near its top (before it writes or
 *                     returns anything) reach a refusal, or does it refuse itself?
 *   - `middlewareStop` — a function handed to a route as middleware: does it refuse?
 *   - `gateStop`    — app-wide middleware (`app.use('*', …)`, Fastify's `onRequest`
 *                     hook): does it refuse, and which paths does it let through by name?
 *
 * What counts as refusing a *stranger* is the hard half. `if (!token) throw 401` does;
 * `if (origin && origin !== APP_URL) throw 403` does not, because a caller who sends no
 * origin at all walks straight past it. So every refusal is read together with the
 * conditions around it, and only counts when those conditions are true for somebody who
 * brought nothing (see `shapeOf`).
 */
import path from 'node:path';
import { Node, SyntaxKind, VariableDeclarationKind } from 'ts-morph';
import type { ArrowFunction, CallExpression, FunctionDeclaration, FunctionExpression, IfStatement, MethodDeclaration, SourceFile } from 'ts-morph';
import type { GuardInfo } from '../../model/types.js';
import { toPosix } from '../../util/paths.js';
import { exactConstantString, functionBehind, objectBehind, objectProp } from './ast.js';
import type { DetectorContext } from './types.js';

/**
 * One place in the code that turns a caller away — a `throw` of a 401, a
 * `res.status(403)`, a redirect to the sign-in page — with where it is and what it does.
 *
 * This is the evidence behind every "checked" verdict: the receipt a reader is shown
 * points at this line, because it is the line that actually says no.
 */
export interface Stop {
  /** Absolute path of the file holding the refusal. */
  file: string;
  line: number;
  /** `answers 401`, `answers 403`, `redirects to sign-in`, `answers not found`, `refuses`. */
  how: string;
  /** The refusal as written, trimmed. */
  snippet: string;
  /**
   * Paths the refusal is written to skip — `if (!user && !pathname.startsWith('/login'))`
   * refuses strangers everywhere except under `/login`. A trailing `*` means "and below".
   */
  allow?: string[];
}

/**
 * A check found in front of a door: either a function the handler calls near its top
 * (or that is handed to the route as middleware) which reaches a refusal, or a refusal
 * the handler writes in its own body. Carries the name a reader would search for and
 * the refusal that proves it is a check, so the screen can say "requirePerson — stops
 * strangers at src/auth.ts:106".
 */
export interface StopCheck {
  /** What to call the check: the function called (`requirePerson`) or `the handler itself`. */
  name: string;
  /** Where the check is called from, when it is a call. */
  callLine: number | null;
  /** The refusal itself. */
  stop: Stop;
  /** The handler refuses in its own body rather than through something it calls. */
  direct: boolean;
}

/**
 * What the top of one route handler holds: the check it starts with, if any, and the
 * functions it calls first.
 *
 * The first calls are kept even when none of them is a check, because they are what
 * the verdict needs next: a function called `requireAdmin` that could not be shown to
 * refuse makes a door "couldn't tell" rather than "open", and a name listed in
 * `atlas.json` as the project's check is matched against them.
 */
export interface TopReading {
  /** The check found, or null when nothing near the top refuses a stranger. */
  check: StopCheck | null;
  /** Names of the functions the handler calls before its first write or return. */
  firstCalls: string[];
  /**
   * The first calls whose function is in this project, was opened and read, and has no
   * refusal App Atlas could find — so an `atlas.json` that lists one of them as a check
   * is not taken at its word (it would make a mere session read "checked").
   */
  notRefusing?: string[];
}

/** How many statements count as "near the top" of a handler. */
const TOP_STATEMENTS = 8;

/** How many calls one function may have resolved before the reader gives up on it. */
const CALL_BUDGET = 40;

/** Statuses that mean "I do not accept who you are", as written in code. */
const STATUS_401 = /\b(401|UNAUTHORIZED|Unauthorized|unauthorized)\b/;
const STATUS_403 = /\b(403|FORBIDDEN|Forbidden|forbidden)\b/;
const STATUS_404 = /\b(404|NOT_FOUND|NotFound)\b/;

/** Calls that answer a request: `res.status(401)`, `c.json(x, 401)`, `reply.code(401)`. */
const ANSWER_CALLS = new Set([
  'status',
  'sendStatus',
  'code',
  'json',
  'send',
  'text',
  'body',
  'end',
  'abort',
  'createError',
  'error',
  'fail',
  'Response',
  'NextResponse',
  'reject',
  'HTTPException',
  'unauthorized',
  'forbidden',
]);

/** A URL that is the sign-in page. Redirecting there is how pages refuse. */
const SIGN_IN_PATH = /(log-?in|sign-?in|signin|\/auth\b|sso|\/account\/login)/i;

/**
 * Words that say a condition is about who is calling. Needed only for the two answers
 * that are not about identity by themselves: a 403 can be a bad origin header, and a
 * 404 is usually a missing record. A 401 needs no such help — it means "who are you?".
 */
const IDENTITY_WORDS =
  /\b(headers?|session|sessions|user|users|auth|authed|authenticated|authorization|authorized|authorised|token|tokens|bearer|viewer|principal|account|identity|claims|jwt|me|role|roles|admin|permission|permissions|signed|signedIn|login|cookie|apiKey|api_key|secret|owner|member|tenant|access|person|caller|isAdmin|can\w*|is_\w+)\b/;

/**
 * Whether code text is about who is calling. Read word by word with camelCase split, so
 * `requireOwner(id)` and `isAdmin` count as well as `user` and `session`.
 */
function aboutIdentity(text: string): boolean {
  return IDENTITY_WORDS.test(text) || IDENTITY_WORDS.test(text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase());
}

/** Condition text about the request's address, or about an optional check. */
const ABOUT_ROUTING = /\b(path|pathname|url|originalUrl|baseUrl|nextUrl|route)\b|optional|allowAnonymous|anonymousAllowed|allowGuest/i;

/** Values a caller sends: the body, the query string, the route's parameters, a form. */
const CLIENT_INPUT = /\b(req|request|c\.req|ctx\.request|ctx\.req)\.(body|query|params)\b|searchParams|\.json\(\)|\.formData\(\)|\.param\(|\.query\(/;

/** Names of things a caller presents as proof, rather than claims about who they are. */
const CREDENTIAL = /token|secret|key|authori[sz]ation|password|passwd|jwt|cookie|signature|bearer|session|header/i;

/** Comparing against something only the server knows: an env var or a named secret. */
const SERVER_SECRET = /process\.env|\benv\.|\b[A-Z][A-Z0-9_]*(SECRET|TOKEN|KEY|PASSWORD)\b/;

const ownStops = new WeakMap<Node, Stop | null>();
const alwaysStops = new WeakMap<Node, Stop | null>();
const fileMayRefuse = new WeakMap<SourceFile, boolean>();

/**
 * Whether a file is code this project wrote. Library internals and type declarations
 * are never read: what a dependency does is the catalog's business.
 */
function readable(sf: SourceFile): boolean {
  const known = fileMayRefuse.get(sf);
  if (known !== undefined) return known;
  const ok = !sf.isDeclarationFile() && !/[\\/]node_modules[\\/]/.test(sf.getFilePath());
  fileMayRefuse.set(sf, ok);
  return ok;
}

function isFunctionLike(node: Node): node is ArrowFunction | FunctionDeclaration | FunctionExpression | MethodDeclaration {
  return (
    Node.isFunctionDeclaration(node) ||
    Node.isFunctionExpression(node) ||
    Node.isArrowFunction(node) ||
    Node.isMethodDeclaration(node)
  );
}

/**
 * The function a call refers to, when that function is written in this project — so
 * `requirePerson(c)` can be followed into `src/auth.ts` and read.
 *
 * Returns nothing for a function from a library or a type declaration: what a
 * dependency does is the catalog's business, and reading its internals would make a
 * verdict depend on code the project does not own. Also returns nothing when the name
 * cannot be traced to one function at all, rather than guessing which one it is.
 */
export function projectFunction(callee: Node): Node | null {
  let target = callee;
  while (Node.isParenthesizedExpression(target) || Node.isAsExpression(target) || Node.isNonNullExpression(target)) {
    target = target.getExpression();
  }
  if (!Node.isIdentifier(target) && !Node.isPropertyAccessExpression(target)) return null;
  let fn: Node | null = null;
  try {
    fn = functionBehind(target);
  } catch {
    return null;
  }
  if (!fn || !isFunctionLike(fn)) return null;
  const sf = fn.getSourceFile();
  if (sf.isDeclarationFile() || /[\\/]node_modules[\\/]/.test(sf.getFilePath())) return null;
  return fn;
}

// ---------------------------------------------------------------------------
// One refusal, and what it does
// ---------------------------------------------------------------------------

/**
 * Whether a node is itself a refusal, and of what kind. Looks at throws and at calls
 * that answer a request; the status (or the sign-in redirect) has to be in the node.
 */
function refusalKind(node: Node): string | null {
  if (Node.isThrowStatement(node)) {
    const text = node.getText();
    if (STATUS_401.test(text)) return 'answers 401';
    if (STATUS_403.test(text)) return 'answers 403';
    const thrown = node.getExpression();
    if (thrown && Node.isCallExpression(thrown)) {
      const name = lastName(thrown.getExpression());
      if (name === 'redirect' && SIGN_IN_PATH.test(thrown.getArguments()[0]?.getText() ?? '')) {
        return 'redirects to sign-in';
      }
      if (name === 'notFound') return 'answers not found';
    }
    if (STATUS_404.test(text)) return 'answers not found';
    if (thrown && raisesRefusingClass(thrown)) return 'answers 401';
    // `throw new UnauthorizedError()` whose status is set somewhere else, by name.
    if (thrown && Node.isNewExpression(thrown)) {
      const cls = thrown.getExpression().getText();
      if (/(Unauthori[sz]ed|Unauthenticated|NotAuthenticated)/.test(cls)) return 'answers 401';
      if (/Forbidden/.test(cls)) return 'answers 403';
    }
    return null;
  }
  if (!Node.isCallExpression(node) && !Node.isNewExpression(node)) return null;
  const name = lastName(node.getExpression());
  if (!name) return null;

  // An auth library's own "turn them away": Clerk's `auth.protect()`, `redirectToSignIn()`.
  if (name === 'protect' && /\bauth\b/.test(node.getExpression().getText())) return 'refuses (auth library)';
  if (name === 'redirectToSignIn' || name === 'redirectToLogin') return 'redirects to sign-in';
  if (name === 'redirect') {
    const target = node.getArguments()[0];
    if (!target) return null;
    if (SIGN_IN_PATH.test(target.getText())) return 'redirects to sign-in';
    // `url.pathname = '/login'; return NextResponse.redirect(url)` — Supabase's own
    // middleware template. The target is a variable; the sign-in path is set just above.
    if (Node.isIdentifier(target)) {
      const block = node.getFirstAncestor((a) => Node.isBlock(a));
      const before = block ? block.getText().slice(0, node.getStart() - block.getStart()) : '';
      const assigned = new RegExp(`\\b${target.getText()}\\.pathname\\s*=\\s*([^;\\n]+)`).exec(before);
      if (assigned && SIGN_IN_PATH.test(assigned[1])) return 'redirects to sign-in';
    }
    return null;
  }
  if (name === 'notFound') return 'answers not found';
  // `reject(new AuthenticationError(…))`, `next(new UnauthorizedError())` — the error's
  // class says what the answer is (#265).
  if ((name === 'reject' || name === 'next') && Node.isCallExpression(node)) {
    const raised = node.getArguments()[0];
    if (raised && Node.isNewExpression(raised)) {
      const cls = raised.getExpression().getText();
      if (raisesRefusingClass(raised) || /(Unauthori[sz]ed|Unauthenticated|NotAuthenticated)/.test(cls)) return 'answers 401';
      if (/Forbidden/.test(cls)) return 'answers 403';
    }
  }
  // A log line is not an answer: `console.error('Unauthorized …')`.
  if (/^(console|logger|log|this\.logger|this\.log)\./.test(node.getExpression().getText())) return null;
  if (!ANSWER_CALLS.has(name)) {
    // The status handed to a helper: `return errorResponse('Unauthorized', 401)`.
    const status = node.getArguments().find((a) => Node.isNumericLiteral(a) && /^(401|403)$/.test(a.getText()));
    if (status) return status.getText() === '401' ? 'answers 401' : 'answers 403';
    return null;
  }
  const text = node.getText();
  if (STATUS_401.test(text)) return 'answers 401';
  if (STATUS_403.test(text)) return 'answers 403';
  if (STATUS_404.test(text)) return 'answers not found';
  return null;
}

/**
 * `throw new AuthError()` where the class itself carries the 401 — mastodon's shape
 * (#265). One hop to the class declaration, project code only.
 */
function raisesRefusingClass(thrown: Node): boolean {
  if (!Node.isNewExpression(thrown)) return false;
  const target = thrown.getExpression();
  const symbol = target.getSymbol();
  if (!symbol) return false;
  let aliased;
  try {
    aliased = symbol.getAliasedSymbol();
  } catch {
    aliased = undefined;
  }
  for (const declaration of (aliased ?? symbol).getDeclarations() ?? []) {
    const sf = declaration.getSourceFile();
    if (sf.isDeclarationFile() || /[\\/]node_modules[\\/]/.test(sf.getFilePath())) continue;
    if (Node.isClassDeclaration(declaration) && /\b(401|UNAUTHORIZED)\b/.test(declaration.getText())) return true;
  }
  return false;
}

function lastName(node: Node): string | null {
  if (Node.isIdentifier(node)) return node.getText();
  if (Node.isPropertyAccessExpression(node)) return node.getName();
  if (Node.isCallExpression(node)) return lastName(node.getExpression());
  return null;
}

// ---------------------------------------------------------------------------
// Whether the conditions around a refusal let a stranger past
// ---------------------------------------------------------------------------

/**
 * What a condition is true for: `absent` when it is true for somebody who brought no
 * identity (`!token`, `user == null`, `token !== expected`), `present` when it is true
 * only for somebody who did (`token`, `session && session.user`), `other` when it is
 * about something else entirely (`mode === 'production'`, `origin && origin !== X`).
 */
export function shapeOf(cond: Node): 'absent' | 'present' | 'other' {
  // About *where* the request is going, or about whether a check is wanted at all — never
  // about who is calling. `!PUBLIC.includes(req.path)` must not read as "no identity".
  if (ABOUT_ROUTING.test(cond.getText())) return 'other';
  if (Node.isParenthesizedExpression(cond) || Node.isAsExpression(cond) || Node.isNonNullExpression(cond)) {
    return shapeOf(cond.getExpression());
  }
  if (Node.isPrefixUnaryExpression(cond) && cond.getOperatorToken() === SyntaxKind.ExclamationToken) {
    const inner = shapeOf(cond.getOperand());
    return inner === 'absent' ? 'present' : inner === 'present' ? 'absent' : 'other';
  }
  if (Node.isBinaryExpression(cond)) {
    const op = cond.getOperatorToken().getKind();
    const left = cond.getLeft();
    const right = cond.getRight();
    if (op === SyntaxKind.BarBarToken) {
      const a = shapeOf(left);
      const b = shapeOf(right);
      if (a === 'absent' || b === 'absent') return 'absent';
      return a === 'present' && b === 'present' ? 'present' : 'other';
    }
    if (op === SyntaxKind.AmpersandAmpersandToken) {
      const a = shapeOf(left);
      const b = shapeOf(right);
      if (a === 'absent' && b === 'absent') return 'absent';
      if (a === 'present' && b !== 'absent') return 'present';
      return 'other';
    }
    const nullish = (n: Node) => n.getKind() === SyntaxKind.NullKeyword || n.getText() === 'undefined';
    const literal = (n: Node) =>
      Node.isStringLiteral(n) || Node.isNumericLiteral(n) || Node.isNoSubstitutionTemplateLiteral(n) ||
      n.getKind() === SyntaxKind.TrueKeyword || n.getKind() === SyntaxKind.FalseKeyword;
    const equal = op === SyntaxKind.EqualsEqualsEqualsToken || op === SyntaxKind.EqualsEqualsToken;
    const unequal = op === SyntaxKind.ExclamationEqualsEqualsToken || op === SyntaxKind.ExclamationEqualsToken;
    if (!equal && !unequal) return 'other';
    if (nullish(left) || nullish(right)) return equal ? 'absent' : 'present';
    // `typeof token !== 'string'`
    const typeofSide = [left, right].find((n) => Node.isTypeOfExpression(n));
    if (typeofSide) {
      const other = typeofSide === left ? right : left;
      if (other.getText().replace(/['"`]/g, '') === 'undefined') return equal ? 'absent' : 'present';
      return equal ? 'present' : 'absent';
    }
    if (literal(left) || literal(right)) {
      // `role !== 'admin'` is about who is calling; `method !== 'GET'` is not.
      const subject = literal(left) ? right : left;
      if (!aboutIdentity(subject.getText())) return 'other';
      return equal ? 'present' : 'absent';
    }
    // `token !== expected` — a mismatch, which is what an absent token is too.
    return equal ? 'present' : 'absent';
  }
  if (
    Node.isIdentifier(cond) ||
    Node.isPropertyAccessExpression(cond) ||
    Node.isElementAccessExpression(cond) ||
    Node.isCallExpression(cond) ||
    Node.isAwaitExpression(cond)
  ) {
    return 'present';
  }
  return 'other';
}

/**
 * Whether a refusal at `node` is reached by a stranger: every `if` between it and the
 * function must be true for somebody who brought nothing. Nothing inside a `catch`
 * counts: a catch describes an upstream failure, and "the vendor said 401" is not a lock
 * on this door. `try { verify(token) } catch { return 401 }` is lost to this rule and
 * comes out "couldn't tell", which is the direction this tool can afford to be wrong in.
 */
function reachedByStranger(node: Node, fn: Node, kind: string, allow?: string[]): boolean {
  if (!endsTheRequest(node, fn)) return false;
  const conditions: Node[] = [];
  let child: Node = node;
  let parent = node.getParent();
  while (parent && parent !== fn) {
    if (Node.isIfStatement(parent)) {
      const cond = parent.getExpression();
      if (child === parent.getThenStatement()) {
        if (shapeOf(cond) === 'absent') {
          conditions.push(cond);
        } else {
          // `if (!user && !pathname.startsWith('/login'))` — refuses strangers everywhere
          // except the paths it names. The paths are kept; the rest must be about identity.
          const split = splitAllowTerms(cond);
          if (!split || split.rest.some((term) => shapeOf(term) !== 'absent')) return false;
          if (split.rest.length === 0 && split.allow.length === 0) return false;
          allow?.push(...split.allow);
          conditions.push(...split.rest);
        }
      } else if (child === parent.getElseStatement()) {
        if (shapeOf(cond) !== 'present') return false;
        conditions.push(cond);
      }
    } else if (Node.isConditionalExpression(parent)) {
      const cond = parent.getCondition();
      if (child === parent.getWhenTrue()) {
        if (shapeOf(cond) !== 'absent') return false;
        conditions.push(cond);
      } else if (child === parent.getWhenFalse()) {
        if (shapeOf(cond) !== 'present') return false;
        conditions.push(cond);
      }
    } else if (Node.isCatchClause(parent)) {
      // A catch describes an upstream failure — "the vendor said 401" — not a decision
      // about this door's caller (#155's rule, kept here).
      return false;
    } else if (Node.isCaseClause(parent) || Node.isDefaultClause(parent)) {
      return false;
    } else if (Node.isBinaryExpression(parent)) {
      // `token || reply.code(401)…` and `ok && next()` — a short-circuit is a condition too.
      const op = parent.getOperatorToken().getKind();
      if (child === parent.getRight()) {
        const shape = shapeOf(parent.getLeft());
        if (op === SyntaxKind.BarBarToken && shape !== 'present') return false;
        if (op === SyntaxKind.AmpersandAmpersandToken && shape !== 'absent') return false;
        if (op === SyntaxKind.BarBarToken || op === SyntaxKind.AmpersandAmpersandToken) conditions.push(parent.getLeft());
      }
    }
    child = parent;
    parent = parent.getParent();
  }
  // "Identity" the caller typed into the request is not identity: `const { userId } =
  // await req.json(); if (!userId) return 401` lets anybody in who sends a userId.
  if (conditions.some(trustsClient)) return false;
  if (kind === 'answers 403' || kind === 'answers not found') {
    // Not about identity by themselves: the condition (or, for a 403, the refusal's
    // own words) has to say it is about who is calling.
    const words = conditions.map((c) => c.getText()).join(' ') + (kind === 'answers 403' ? ` ${node.getText()}` : '');
    if (!aboutIdentity(words)) return false;
    if (kind === 'answers not found' && conditions.length === 0) return false;
  }
  return true;
}

/** Whether `node` sits inside any condition between it and `fn`. */
function conditional(node: Node, fn: Node): boolean {
  let child: Node = node;
  let parent = node.getParent();
  while (parent && parent !== fn) {
    if (Node.isIfStatement(parent) && child !== parent.getExpression()) return true;
    if (Node.isConditionalExpression(parent) && child !== parent.getCondition()) return true;
    if (Node.isCatchClause(parent) || Node.isCaseClause(parent) || Node.isDefaultClause(parent)) return true;
    if (
      Node.isBinaryExpression(parent) &&
      child === parent.getRight() &&
      [SyntaxKind.BarBarToken, SyntaxKind.AmpersandAmpersandToken, SyntaxKind.QuestionQuestionToken].includes(
        parent.getOperatorToken().getKind(),
      )
    ) {
      return true;
    }
    child = parent;
    parent = parent.getParent();
  }
  return false;
}

/** The terms of an `a && b && c` chain. */
function andTerms(cond: Node): Node[] {
  if (Node.isParenthesizedExpression(cond)) return andTerms(cond.getExpression());
  if (Node.isBinaryExpression(cond) && cond.getOperatorToken().getKind() === SyntaxKind.AmpersandAmpersandToken) {
    return [...andTerms(cond.getLeft()), ...andTerms(cond.getRight())];
  }
  return [cond];
}

/**
 * Splits a condition into the paths it skips and the rest: `!user && !path.startsWith
 * ('/login')` → allow `/login/*`, rest `!user`. `null` when a routing term cannot be read
 * as a list of paths, because then which doors it covers is not known.
 */
function splitAllowTerms(cond: Node): { allow: string[]; rest: Node[] } | null {
  const allow: string[] = [];
  const rest: Node[] = [];
  for (const term of andTerms(cond)) {
    if (!ABOUT_ROUTING.test(term.getText())) {
      rest.push(term);
      continue;
    }
    let inner: Node = term;
    while (Node.isParenthesizedExpression(inner)) inner = inner.getExpression();
    if (!Node.isPrefixUnaryExpression(inner) || inner.getOperatorToken() !== SyntaxKind.ExclamationToken) return null;
    const paths = allowListPaths(inner.getOperand());
    if (!paths) return null;
    allow.push(...paths);
  }
  return { allow, rest };
}

/** The pieces of a condition joined by `&&`, `||` and `!`. */
function termsOf(cond: Node): Node[] {
  let node = cond;
  while (Node.isParenthesizedExpression(node) || (Node.isPrefixUnaryExpression(node) && node.getOperatorToken() === SyntaxKind.ExclamationToken)) {
    node = Node.isParenthesizedExpression(node) ? node.getExpression() : (node as unknown as { getOperand(): Node }).getOperand();
  }
  if (Node.isBinaryExpression(node)) {
    const op = node.getOperatorToken().getKind();
    if (op === SyntaxKind.AmpersandAmpersandToken || op === SyntaxKind.BarBarToken) {
      return [...termsOf(node.getLeft()), ...termsOf(node.getRight())];
    }
  }
  return [node];
}

/**
 * Whether a condition rests on a value the caller sent, without comparing it to a secret
 * only the server knows. `if (!userId)` with `userId` from the body is such a condition;
 * `if (req.query.secret !== process.env.CRON_SECRET)` is not.
 */
function trustsClient(cond: Node): boolean {
  // A condition that compares against a server-side secret is checking a credential the
  // caller sent, which is the whole point of the check.
  if (SERVER_SECRET.test(cond.getText())) return false;
  for (const term of termsOf(cond)) {
    // A credential the caller sends (a token, a key, an auth header) is what a check
    // verifies; an identity claim (`userId`, `ownerId`, `role`) is what it must not trust.
    if (CREDENTIAL.test(term.getText())) continue;
    if (!dependsOnClientInput(term)) continue;
    if (Node.isBinaryExpression(term) && SERVER_SECRET.test(term.getText())) continue;
    return true;
  }
  return false;
}

function dependsOnClientInput(term: Node): boolean {
  if (CLIENT_INPUT.test(term.getText())) return true;
  const ids = Node.isIdentifier(term) ? [term] : term.getDescendantsOfKind(SyntaxKind.Identifier);
  for (const id of ids.slice(0, 12)) {
    let defs: Node[] = [];
    try {
      defs = id.getDefinitionNodes();
    } catch {
      continue;
    }
    for (const def of defs) {
      const decl = Node.isVariableDeclaration(def) ? def : def.getFirstAncestor((a) => Node.isVariableDeclaration(a));
      const init = decl && Node.isVariableDeclaration(decl) ? decl.getInitializer() : undefined;
      if (init && CLIENT_INPUT.test(init.getText())) return true;
    }
  }
  return false;
}

/** Calls that end a request on their own, by throwing: Next.js's `redirect()`, SvelteKit's `error()`. */
const THROWING_HELPERS = new Set(['redirect', 'notFound', 'error', 'redirectToSignIn', 'redirectToLogin', 'reject', 'abort']);

/**
 * Whether a refusal actually stops the handler. `if (!user) { res.status(401).json(…) }`
 * followed by a database write answers 401 *and does the write* — the most common way an
 * agent-written check fails. Throws and returns end it; so does falling off the end of
 * the function, or a `return` after the refusal in the same block.
 */
function endsTheRequest(node: Node, fn: Node): boolean {
  if (Node.isThrowStatement(node)) return true;
  if (Node.isCallExpression(node) || Node.isNewExpression(node)) {
    const callee = node.getExpression();
    if (Node.isIdentifier(callee) && THROWING_HELPERS.has(callee.getText())) return true;
    if (Node.isPropertyAccessExpression(callee) && callee.getName() === 'protect') return true;
  }
  let child: Node = node;
  let parent = node.getParent();
  while (parent && parent !== fn) {
    if (Node.isReturnStatement(parent) || Node.isThrowStatement(parent)) return true;
    if (Node.isArrowFunction(parent) && child === parent.getBody()) return true;
    if (Node.isBlock(parent) || Node.isSourceFile(parent)) {
      const siblings = parent.getStatements();
      const after = siblings.slice(siblings.indexOf(child as never) + 1);
      if (after.length > 0) return Node.isReturnStatement(after[0]) || Node.isThrowStatement(after[0]);
    }
    child = parent;
    parent = parent.getParent();
  }
  // Fell off the end of the function: nothing after the refusal runs.
  return true;
}

type Continuation = (call: CallExpression) => boolean;

/** Hono passes the rest of the request as argument two, regardless of its name. */
function honoContinuation(fn: Node): Continuation {
  const second = isFunctionLike(fn) ? fn.getParameters()[1] : undefined;
  function boundToSecond(target: Node, hops: number): boolean {
    if (Node.isParenthesizedExpression(target) || Node.isAsExpression(target) ||
        Node.isNonNullExpression(target) || Node.isPropertyAccessExpression(target) ||
        Node.isElementAccessExpression(target)) return boundToSecond(target.getExpression(), hops);
    if (!Node.isIdentifier(target)) return false;
    const binding = target.getSymbol()?.getDeclarations()[0];
    if (!binding || !second) return false;
    if (binding === second || (Node.isBindingElement(binding) && binding.getAncestors().includes(second))) return true;
    if (hops <= 0 || !Node.isVariableDeclaration(binding) ||
        binding.getVariableStatement()?.getDeclarationKind() !== VariableDeclarationKind.Const) return false;
    const init = binding.getInitializer();
    return Boolean(init && boundToSecond(init, hops - 1));
  }
  return (call) => boundToSecond(call.getExpression(), 3);
}

function invokesContinuation(node: Node, continuation: Continuation): boolean {
  if (isFunctionLike(node)) return false;
  return (Node.isCallExpression(node) && continuation(node)) ||
    node.forEachChild((child) => invokesContinuation(child, continuation) || undefined) === true;
}

/**
 * Whether a stranger can leave the function before reaching `node` — an earlier `return`
 * or continuation on a condition that is not "the caller has an identity". `if (!token)
 * return null` before `throw new HttpError(401)` means the 401 is only for a bad token,
 * and somebody who sends none is let through. Exits on an allow-list of paths and for
 * CORS preflight are not counted here; `gateStop` reads those.
 */
function strangerLeavesBefore(node: Node, fn: Node, continuation?: Continuation): boolean {
  if (continuation && invokesContinuation(node, continuation)) return true;
  let child: Node = node;
  let parent = node.getParent();
  while (parent && parent !== fn) {
    if (Node.isBlock(parent)) {
      const siblings = parent.getStatements();
      for (const sibling of siblings.slice(0, siblings.indexOf(child as never))) {
        if (exitsForAStranger(sibling, fn, continuation)) return true;
      }
    }
    if (continuation && Node.isIfStatement(parent) && child !== parent.getExpression() &&
        invokesContinuation(parent.getExpression(), continuation)) return true;
    child = parent;
    parent = parent.getParent();
  }
  return false;
}

function exitsForAStranger(statement: Node, fn: Node, continuation?: Continuation): boolean {
  const exits: Node[] = [];
  const visit = (n: Node) => {
    if (n !== statement && isFunctionLike(n)) return;
    if (Node.isReturnStatement(n)) exits.push(n);
    else if (Node.isCallExpression(n) && (continuation ? continuation(n) : /^(next|done)$/.test(n.getExpression().getText()))) exits.push(n);
    n.forEachChild(visit);
  };
  visit(statement);
  for (const exit of exits) {
    const continues = continuation && Node.isCallExpression(exit) && continuation(exit);
    if (!continues && containsRefusal(exit)) continue;
    let ok = false;
    let child: Node = exit;
    let parent = exit.getParent();
    while (parent && parent !== fn && !ok) {
      if (Node.isIfStatement(parent)) {
        const cond = parent.getExpression();
        const shape = shapeOf(cond);
        if (child === parent.getThenStatement()) {
          ok = shape === 'present' || allowListPaths(cond) !== null || preflight(cond) ||
            (!continues && containsRefusal(child));
        } else if (child === parent.getElseStatement()) {
          ok = shape === 'absent';
        }
      }
      if (parent === statement) break;
      child = parent;
      parent = parent.getParent();
    }
    if (!ok) return true;
  }
  return false;
}

/** `req.method === 'OPTIONS'` — a CORS preflight, which carries no identity by design. */
function preflight(cond: Node): boolean {
  const text = cond.getText();
  return /\bmethod\b/.test(text) && /OPTIONS|HEAD/.test(text) && !/GET|POST|PUT|PATCH|DELETE/.test(text);
}

function stopAt(node: Node, how: string): Stop {
  const text = node.getText().replace(/\s+/g, ' ').trim();
  return {
    file: node.getSourceFile().getFilePath(),
    line: node.getStartLineNumber(),
    how,
    snippet: text.length > 100 ? `${text.slice(0, 99)}…` : text,
  };
}

// ---------------------------------------------------------------------------
// A function's own refusal, following calls a bounded number of hops
// ---------------------------------------------------------------------------

/**
 * The refusal a stranger meets when this function runs, if there is one — in its own
 * body, or in a function it calls (`hops` deep, project code only).
 *
 * A call it makes unconditionally is followed with the full rule: `requireAdmin` calling
 * `requireUser` first stops whoever `requireUser` stops. A call it makes inside a
 * condition only counts when the function called *always* refuses — parse-server's
 * `if (!token) return invalidRequest(req, res)` — and the condition around the call is
 * then read exactly as it would be around a `throw`. For Hono middleware, the second
 * parameter hands control to the door, even if it has a name other than `next`.
 */
export function refusalIn(fn: Node, hops: number, hono = false): Stop | null {
  if (hono) return scanForRefusal(fn, hops, honoContinuation(fn));
  if (hops >= 1) {
    const memo = ownStops.get(fn);
    if (memo !== undefined && hops === 1) return memo;
  }
  const found = scanForRefusal(fn, hops);
  if (hops === 1) ownStops.set(fn, found);
  return found;
}

function scanForRefusal(fn: Node, hops: number, continuation?: Continuation): Stop | null {
  if (!isFunctionLike(fn) || !readable(fn.getSourceFile())) return null;
  let found: Stop | null = null;
  let budget = CALL_BUDGET;
  fn.forEachDescendant((child, traversal) => {
    if (found) {
      traversal.stop();
      return;
    }
    if (isFunctionLike(child) && child !== fn) {
      // A nested function that does not run during the call (a callback, a returned
      // middleware) is somebody else's refusal (#261). Promise executors do run, and are
      // read (#265).
      const parent = child.getParent();
      if (!(parent && Node.isNewExpression(parent) && parent.getExpression().getText() === 'Promise')) {
        traversal.skip();
        return;
      }
    }
    const kind = Node.isCallExpression(child) && continuation?.(child) ? null : refusalKind(child);
    if (kind) {
      const allow: string[] = [];
      if (reachedByStranger(child, fn, kind, allow) && !strangerLeavesBefore(child, fn, continuation)) {
        found = { ...stopAt(child, kind), ...(allow.length > 0 ? { allow } : {}) };
      }
      if (Node.isThrowStatement(child) || found) traversal.skip();
      return;
    }
    if (hops <= 0 || !Node.isCallExpression(child) || budget <= 0) return;
    budget -= 1;
    const callee = projectFunction(child.getExpression());
    if (!callee || callee === fn) return;
    if (!conditional(child, fn)) {
      const inner = refusalIn(callee, hops - 1);
      if (inner && !strangerLeavesBefore(child, fn, continuation)) found = inner;
      return;
    }
    const always = alwaysRefuses(callee);
    if (always && reachedByStranger(child, fn, always.how) && !strangerLeavesBefore(child, fn, continuation)) found = always;
  });
  return found;
}

/**
 * A function that refuses every time it is called — `function invalidRequest(req, res) {
 * res.status(403); … }` — so calling it *is* the refusal, and the question becomes the
 * condition around the call.
 */
function alwaysRefuses(fn: Node): Stop | null {
  const memo = alwaysStops.get(fn);
  if (memo !== undefined) return memo;
  let found: Stop | null = null;
  const body = Node.isFunctionDeclaration(fn) || Node.isFunctionExpression(fn) || Node.isArrowFunction(fn) || Node.isMethodDeclaration(fn)
    ? (fn as unknown as { getBody(): Node | undefined }).getBody()
    : undefined;
  if (body && readable(fn.getSourceFile())) {
    const statements = Node.isBlock(body) ? body.getStatements() : [body];
    for (const statement of statements) {
      if (Node.isReturnStatement(statement) || Node.isExpressionStatement(statement) || Node.isThrowStatement(statement) || !Node.isBlock(body)) {
        const target = Node.isReturnStatement(statement) || Node.isExpressionStatement(statement) ? statement.getExpression() : statement;
        if (!target) continue;
        const candidates = [target, ...target.getDescendants()];
        const hit = candidates.find((n) => refusalKind(n) !== null && !conditional(n, fn));
        if (hit) {
          const kind = refusalKind(hit)!;
          // Status words only; a function that always 404s is a not-found helper.
          if (kind === 'answers 401' || kind === 'answers 403' || kind === 'redirects to sign-in') {
            found = stopAt(hit, kind);
            break;
          }
        }
      }
      // Anything that can end the function early means it does not always refuse.
      if (Node.isIfStatement(statement) || Node.isReturnStatement(statement)) break;
    }
  }
  alwaysStops.set(fn, found);
  return found;
}

// ---------------------------------------------------------------------------
// The top of a handler
// ---------------------------------------------------------------------------

/** Calls that change stored data. Reaching one ends "the top" of a handler. */
const WRITE_CALL = /^(run|insert\w*|update\w*|upsert\w*|delete\w*|destroy|create|createMany|save|execute|batch|put|remove|increment|decrement|push)$/;

function bodyStatements(fn: Node): Node[] | null {
  if (!isFunctionLike(fn)) return null;
  const body = (fn as unknown as { getBody(): Node | undefined }).getBody();
  if (!body) return null;
  if (Node.isBlock(body)) return body.getStatements();
  return [body];
}

/** The call a statement is mostly about: `const me = await requirePerson(c)` → `requirePerson(c)`. */
function mainCall(statement: Node): Node | null {
  let expr: Node | undefined;
  if (Node.isExpressionStatement(statement) || Node.isReturnStatement(statement)) expr = statement.getExpression();
  else if (Node.isVariableStatement(statement)) {
    const decls = statement.getDeclarations();
    expr = decls.length === 1 ? decls[0].getInitializer() : undefined;
  } else if (Node.isCallExpression(statement) || Node.isAwaitExpression(statement)) expr = statement;
  while (
    expr &&
    (Node.isAwaitExpression(expr) ||
      Node.isParenthesizedExpression(expr) ||
      Node.isAsExpression(expr) ||
      Node.isNonNullExpression(expr) ||
      Node.isSatisfiesExpression(expr))
  ) {
    expr = expr.getExpression();
  }
  return expr && Node.isCallExpression(expr) ? expr : null;
}

function writesData(statement: Node): boolean {
  const calls = Node.isCallExpression(statement) ? [statement] : [];
  calls.push(...statement.getDescendantsOfKind(SyntaxKind.CallExpression));
  return calls.some((call) => {
    const name = lastName(call.getExpression());
    return name !== null && WRITE_CALL.test(name);
  });
}

function exits(statement: Node): boolean {
  if (Node.isReturnStatement(statement) || Node.isThrowStatement(statement)) return true;
  return statement.getDescendants().some((n) => Node.isReturnStatement(n) || Node.isThrowStatement(n));
}

/**
 * Reads the top of a route handler: the statements before it first writes data or
 * returns. A call there whose function (followed up to two hops inside the project)
 * refuses a stranger makes the door checked, and the receipt is the refusal. An `if`
 * there that refuses on its own (`if (!session) redirect('/login')`) does the same.
 *
 * Hono handlers can also continue past a standalone server-error branch. Calling
 * their second parameter hands control to the next step. The names of the calls are returned
 * either way, so an `atlas.json` that says
 * `requireAgent` is a check can be verified against what the handler really calls.
 */
export function stopAtTop(handler: Node, hono = false): TopReading {
  const body = bodyStatements(handler);
  const firstCalls: string[] = [];
  const notRefusing: string[] = [];
  if (!body) return { check: null, firstCalls };
  const continuation = hono ? honoContinuation(handler) : undefined;
  // `try { … } catch { return 500 }` around the whole handler is how agents write it; the
  // top of the handler is the top of the `try`.
  const statements = body.flatMap((statement) =>
    Node.isTryStatement(statement) ? statement.getTryBlock().getStatements() : [statement],
  );

  for (const statement of statements.slice(0, TOP_STATEMENTS)) {
    if (Node.isIfStatement(statement)) {
      // `if (refuseAnonymous(req, res)) return;` — the helper answers 401 itself and
      // reports that it did; the handler only stops. The helper's refusal is the check.
      const helper = checkingHelper(statement);
      if (helper && (!continuation || !strangerLeavesBefore(statement.getExpression(), handler, continuation))) {
        return { check: helper, firstCalls };
      }
      const stop = refusalInStatement(statement, handler, continuation);
      if (stop) return { check: { name: handlerRefusalName(stop.how), callLine: null, stop, direct: true }, firstCalls };
      if (writesData(statement) || (exits(statement) && !(hono && throwsServerError(statement)))) break;
      continue;
    }
    const call = mainCall(statement);
    if (call && Node.isCallExpression(call)) {
      if (continuation && strangerLeavesBefore(call, handler, continuation)) break;
      const name = calleeName(call.getExpression());
      if (name) firstCalls.push(name);
      const direct = refusalKind(call);
      if (direct && !Node.isReturnStatement(statement) && reachedByStranger(call, handler, direct)) {
        // `await auth.protect()` / `requireAuth()` from a library that refuses by contract.
        return {
          check: { name: name ?? 'the handler itself', callLine: call.getStartLineNumber(), stop: stopAt(call, direct), direct: false },
          firstCalls,
        };
      }
      const fn = projectFunction(call.getExpression());
      if (fn && fn !== handler) {
        const stop = refusalIn(fn, 1);
        if (stop) {
          return {
            check: { name: name ?? 'a call', callLine: call.getStartLineNumber(), stop, direct: false },
            firstCalls,
          };
        }
        // Read, and nothing in it turns a caller away.
        if (name && readable(fn.getSourceFile())) notRefusing.push(name);
      }
    }
    if (Node.isThrowStatement(statement)) break;
    if (Node.isReturnStatement(statement) || writesData(statement)) break;
  }
  return { check: null, firstCalls, ...(notRefusing.length ? { notRefusing } : {}) };
}

/** A missing server setting sometimes aborts before a credential check can run. */
function throwsServerError(statement: IfStatement): boolean {
  if (statement.getElseStatement()) return false;
  const branch = statement.getThenStatement();
  const statements = Node.isBlock(branch) ? branch.getStatements() : [branch];
  const thrown = statements.length === 1 && Node.isThrowStatement(statements[0]) ? statements[0].getExpression() : undefined;
  if (!thrown || !Node.isNewExpression(thrown)) return false;
  const status = thrown.getArguments()[0];
  return Boolean(status && Node.isNumericLiteral(status) && /^5\d\d$/.test(status.getText()));
}

/** `if (helper(req, res)) return;` where `helper` refuses a stranger — that helper, as a check. */
function checkingHelper(statement: Node): StopCheck | null {
  if (!Node.isIfStatement(statement)) return null;
  let cond: Node = statement.getExpression();
  while (Node.isAwaitExpression(cond) || Node.isParenthesizedExpression(cond)) cond = cond.getExpression();
  if (!Node.isCallExpression(cond)) return null;
  const then = statement.getThenStatement();
  const bare = (n: Node) => Node.isReturnStatement(n) && !n.getExpression();
  if (!(bare(then) || (Node.isBlock(then) && then.getStatements().length === 1 && bare(then.getStatements()[0])))) return null;
  const fn = projectFunction(cond.getExpression());
  const stop = fn ? refusalIn(fn, 1) : null;
  if (!stop) return null;
  return { name: calleeName(cond.getExpression()) ?? 'a check', callLine: cond.getStartLineNumber(), stop, direct: false };
}

/** A refusal inside one statement of `fn`, read with `fn`'s conditions. */
function refusalInStatement(statement: Node, fn: Node, continuation?: Continuation): Stop | null {
  let found: Stop | null = null;
  statement.forEachDescendant((child, traversal) => {
    if (found) {
      traversal.stop();
      return;
    }
    if (isFunctionLike(child)) {
      traversal.skip();
      return;
    }
    const kind = refusalKind(child);
    if (kind && reachedByStranger(child, fn, kind) && (!continuation || !strangerLeavesBefore(child, fn, continuation))) {
      found = stopAt(child, kind);
      return;
    }
    if (Node.isCallExpression(child) && conditional(child, fn)) {
      const callee = projectFunction(child.getExpression());
      const always = callee ? alwaysRefuses(callee) : null;
      if (always && reachedByStranger(child, fn, always.how) &&
          (!continuation || !strangerLeavesBefore(child, fn, continuation))) found = always;
    }
  });
  return found;
}

/**
 * The name to show for a called check — `requirePerson`, `auth.requireUser`,
 * `this.guard` — written the way the code writes it, because that is what a reader
 * will search for. A very long chain is shortened to its last part. Null for a call
 * that has no name, such as one on the result of another call.
 */
export function calleeName(callee: Node): string | null {
  if (Node.isIdentifier(callee)) return callee.getText();
  if (Node.isPropertyAccessExpression(callee)) {
    const text = callee.getText().replace(/\s+/g, '');
    return text.length <= 60 ? text : callee.getName();
  }
  return null;
}

// ---------------------------------------------------------------------------
// Middleware handed to a route, and app-wide middleware
// ---------------------------------------------------------------------------

/**
 * The function a middleware argument stands for: an inline function, a name, or a
 * factory's product — `requireRole('admin')` is a call whose *returned* function is the
 * middleware.
 */
export function middlewareFunction(arg: Node): Node | null {
  if (isFunctionLike(arg)) return arg;
  if (Node.isCallExpression(arg)) {
    const factory = projectFunction(arg.getExpression());
    if (!factory) return null;
    const statements = bodyStatements(factory) ?? [];
    for (const statement of statements) {
      const value = Node.isReturnStatement(statement) ? statement.getExpression() : Node.isArrowFunction(statement) ? statement : undefined;
      if (value && isFunctionLike(value)) return value;
    }
    return null;
  }
  return projectFunction(arg);
}

/**
 * Whether a middleware handed to one route — `app.get('/x', requireAuth, handler)` —
 * turns a stranger away, and what to call it if so.
 *
 * Reads the middleware's own code and the functions it calls directly (one hop), and
 * returns the check with its refusal, or null when nothing there refuses. A middleware
 * whose name sounds like a check but that only reads the session and carries on is
 * deliberately not a check: the name is never the evidence. For Hono, the second
 * parameter continues the request, whatever it is called.
 */
export function middlewareStop(arg: Node, hono = false): StopCheck | null {
  const fn = middlewareFunction(arg);
  if (!fn) return null;
  const stop = refusalIn(fn, 1, hono);
  if (!stop) return null;
  const callee = Node.isCallExpression(arg) ? arg.getExpression() : arg;
  const name = isFunctionLike(arg) ? 'an inline check' : (calleeName(callee) ?? 'a middleware');
  return { name, callLine: arg.getStartLineNumber(), stop, direct: false };
}

/**
 * What reading an app-wide check (`app.use('*', …)`, Fastify's `onRequest` hook) found:
 * the refusal that turns strangers away, and the paths it waves through before that.
 *
 * The paths matter as much as the refusal. A gate that refuses everyone except
 * `/api/health` and `/api/webhooks/*` checks every door but those, and the doors it
 * waves through are judged on their own.
 */
export interface GateReading {
  /** The refusal that turns a stranger away. */
  stop: Stop;
  /** Paths it lets through by name. A trailing `*` means "and everything under it". */
  allow: string[];
  /** Where the allow-list is checked, for the receipt. */
  allowLine: number | null;
  /** It lets some requests through on a condition that could not be read. */
  unclear: boolean;
}

/**
 * Reads app-wide middleware: whether it refuses a stranger, and what it waves through
 * before that refusal. `if (PUBLIC.has(path)) return;` is an allow-list and the paths in
 * it are read out of the code (following constants into other files). `if (token) {…
 * return }` is the signed-in path and is fine. Anything else that ends the middleware
 * early on a condition this cannot read makes the whole gate unclear. For Hono, this
 * follows the middleware's second parameter as well as returns. Those doors are
 * "couldn't tell", never "checked".
 */
export function gateStop(fn: Node, hops = 1, hono = false): GateReading | null {
  const statements = bodyStatements(fn);
  if (!statements) return null;
  const stop = refusalIn(fn, hops, hono);
  if (!stop) return null;
  const continuation = hono ? honoContinuation(fn) : undefined;

  const allow: string[] = [...(stop.allow ?? [])];
  let allowLine: number | null = stop.allow?.length ? stop.line : null;
  let unclear = false;
  // Only a refusal written inside this function marks where its waved-through exits end;
  // one in a helper (even a helper above it in the file) leaves every statement to read.
  const inside =
    stop.file === fn.getSourceFile().getFilePath() &&
    stop.line >= fn.getStartLineNumber() &&
    stop.line <= fn.getEndLineNumber();
  for (const statement of statements) {
    if (inside && statement.getEndLineNumber() >= stop.line) break;
    if (!Node.isIfStatement(statement)) continue;
    const then = statement.getThenStatement();
    if (!exitsOrContinues(then, continuation)) continue;
    // A branch that refuses — on any condition — is not a way past the gate.
    if (containsRefusal(then)) continue;
    const cond = statement.getExpression();
    const paths = allowListPaths(cond);
    if (paths) {
      allow.push(...paths);
      allowLine ??= statement.getStartLineNumber();
      continue;
    }
    const shape = shapeOf(cond);
    if (shape === 'present') continue;
    if (/\bmethod\b/.test(cond.getText()) && /OPTIONS|HEAD/.test(cond.getText()) && !/GET|POST|PUT|PATCH|DELETE/.test(cond.getText())) continue;
    unclear = true;
  }
  return { stop, allow, allowLine, unclear };
}

function containsRefusal(node: Node): boolean {
  if (refusalKind(node)) return true;
  let found = false;
  node.forEachDescendant((child, traversal) => {
    if (found) return traversal.stop();
    if (isFunctionLike(child)) return traversal.skip();
    if (refusalKind(child)) found = true;
  });
  return found;
}

function exitsOrContinues(node: Node, continuation?: Continuation): boolean {
  if (Node.isReturnStatement(node)) return true;
  return node.getDescendants().some(
    (n) =>
      Node.isReturnStatement(n) ||
      (Node.isCallExpression(n) && (continuation ? continuation(n) : /^(next|done)$/.test(n.getExpression().getText()))),
  );
}

/**
 * The paths a condition names, when it is an allow-list check: `PUBLIC.has(path)`,
 * `OPEN.includes(c.req.path)`, `path === '/health'`, `path.startsWith('/public/')`, or
 * several of those joined with `||`. `null` when the condition is anything else, or names
 * a list whose contents cannot be read.
 */
function allowListPaths(cond: Node): string[] | null {
  if (Node.isParenthesizedExpression(cond)) return allowListPaths(cond.getExpression());
  if (Node.isBinaryExpression(cond)) {
    const op = cond.getOperatorToken().getKind();
    if (op === SyntaxKind.BarBarToken) {
      const a = allowListPaths(cond.getLeft());
      const b = allowListPaths(cond.getRight());
      return a && b ? [...a, ...b] : null;
    }
    if (op === SyntaxKind.EqualsEqualsEqualsToken || op === SyntaxKind.EqualsEqualsToken) {
      const left = exactConstantString(cond.getLeft());
      const right = exactConstantString(cond.getRight());
      const value = left ?? right;
      const other = left !== null ? cond.getRight() : cond.getLeft();
      if (value && value.startsWith('/') && /path|url|pathname/i.test(other.getText())) return [value];
    }
    return null;
  }
  if (!Node.isCallExpression(cond)) return null;
  const callee = cond.getExpression();
  if (!Node.isPropertyAccessExpression(callee)) return null;
  const method = callee.getName();
  const arg = cond.getArguments()[0];
  if (method === 'startsWith' && arg) {
    const prefix = exactConstantString(arg);
    if (prefix && prefix.startsWith('/') && /path|url|pathname/i.test(callee.getExpression().getText())) {
      return [`${prefix.replace(/\/$/, '')}/*`];
    }
    return null;
  }
  // `PUBLIC.some((p) => pathname.startsWith(p))` — every entry, and everything under it.
  if (method === 'some' && arg && (Node.isArrowFunction(arg) || Node.isFunctionExpression(arg))) {
    const text = arg.getBody()?.getText() ?? '';
    if (!/\.startsWith\(\s*\w+\s*\)/.test(text) || !/path|url|pathname/i.test(text)) return null;
    const entries = stringsIn(callee.getExpression(), 0);
    return entries ? entries.map((entry) => `${entry.replace(/\/$/, '')}/*`) : null;
  }
  if (method !== 'has' && method !== 'includes') return null;
  return stringsIn(callee.getExpression(), 0);
}

/** The strings in a `Set`, an array, or an object of either, following constants. */
function stringsIn(node: Node, depth: number): string[] | null {
  if (depth > 4) return null;
  if (Node.isParenthesizedExpression(node) || Node.isAsExpression(node) || Node.isSatisfiesExpression(node)) {
    return stringsIn(node.getExpression(), depth);
  }
  if (Node.isArrayLiteralExpression(node)) {
    const out: string[] = [];
    for (const element of node.getElements()) {
      const value = exactConstantString(element);
      if (value === null) return null;
      out.push(value);
    }
    return out;
  }
  if (Node.isNewExpression(node) && /Set$/.test(node.getExpression().getText())) {
    const first = node.getArguments()[0];
    return first ? stringsIn(first, depth + 1) : [];
  }
  if (Node.isIdentifier(node)) {
    for (const declaration of node.getDefinitionNodes()) {
      if (!Node.isVariableDeclaration(declaration)) continue;
      const init = declaration.getInitializer();
      if (init) return stringsIn(init, depth + 1);
    }
    return null;
  }
  if (Node.isElementAccessExpression(node)) {
    // `PUBLIC[mode]` — every value the object could give, which is the honest answer
    // when the key is only known at run time: each of them is public in some mode.
    const object = objectBehind(node.getExpression(), 0);
    if (!object) return null;
    const out: string[] = [];
    for (const prop of object.getProperties()) {
      if (!Node.isPropertyAssignment(prop)) return null;
      const init = prop.getInitializer();
      const values = init ? stringsIn(init, depth + 1) : null;
      if (values === null) return null;
      out.push(...values);
    }
    return out;
  }
  if (Node.isPropertyAccessExpression(node)) {
    const object = objectBehind(node.getExpression(), 0);
    const prop = object?.getProperty(node.getName());
    if (prop && Node.isPropertyAssignment(prop)) {
      const init = prop.getInitializer();
      return init ? stringsIn(init, depth + 1) : null;
    }
    return null;
  }
  return null;
}

/**
 * Whether one entry in an app-wide check's list of public paths covers a route — that
 * is, whether the check waves this route through instead of refusing strangers.
 *
 * Used when deciding which doors an app-wide check protects. An entry is either an
 * exact path (a trailing slash makes no difference) or a prefix ending in `/*`, which
 * covers that path and everything below it.
 */
export function allowCovers(entry: string, route: string): boolean {
  const norm = (p: string) => p.replace(/\/+$/, '') || '/';
  if (entry.endsWith('/*')) {
    const head = norm(entry.slice(0, -2));
    return norm(route) === head || norm(route).startsWith(`${head}/`);
  }
  return norm(entry) === norm(route);
}

// ---------------------------------------------------------------------------
// Turning a stop into the guard a door carries
// ---------------------------------------------------------------------------

/**
 * What a refusal written in the handler itself is called on screen. Named after what it
 * does, because the function holding it is called `GET` or `POST` and "protected by
 * POST" tells a reader nothing (#190). Matches the older detector's `a 401 in the
 * handler`, so the two readings of one refusal merge into one check. `model/access.ts`
 * recognises these names (it cannot import this file) to tell a door's own refusal from
 * a named check.
 */
export function handlerRefusalName(how: string): string {
  if (how === 'answers 401') return 'a 401 in the handler';
  if (how === 'answers 403') return 'a 403 in the handler';
  if (how === 'redirects to sign-in') return 'a sign-in redirect in the handler';
  if (how === 'answers not found') return 'a not-found answer in the handler';
  return 'a refusal in the handler';
}

/**
 * The guard a door carries for a check this file found. Its site is the refusal itself —
 * the line that actually says no — so the evidence link lands on the proof, the same rule
 * every other refusal reader here follows (#261). `refusal` repeats it with the snippet.
 */
export function stopGuard(check: StopCheck, ctx: DetectorContext): GuardInfo {
  const refusalPath = toPosix(path.relative(ctx.project.root, check.stop.file));
  const refusal = { path: refusalPath, line: check.stop.line, nodeId: null, snippet: check.stop.snippet };
  return {
    name: check.direct ? handlerRefusalName(check.stop.how) : check.name,
    how: check.name === 'an inline check' ? 'middleware' : 'call',
    provider: 'custom',
    path: refusalPath,
    line: check.stop.line,
    confidence: 'likely',
    basis: 'refusal',
    refusal,
  };
}

/** Fastify's per-route hooks, which run before the handler like middleware does. */
const ROUTE_HOOKS = ['onRequest', 'preParsing', 'preValidation', 'preHandler'];

/**
 * Everything in front of one route registration, read with the stop-the-caller rule:
 * the middleware handed to it (`app.get('/x', requireAuth, handler)`, Fastify's
 * `{ preHandler: … }`) and the top of the handler itself. Returns the checks found and
 * the names the handler calls first. For Hono, this includes finding when a step
 * hands the request off through its second parameter.
 */
export function routeStops(call: CallExpression, pathIndex: number, ctx: DetectorContext, hono = false): {
  guards: GuardInfo[];
  firstCalls: string[];
  notRefusing?: string[];
} {
  const args = call.getArguments().slice(pathIndex + 1);
  if (args.length === 0) return { guards: [], firstCalls: [] };
  const guards: GuardInfo[] = [];
  const middleware: Node[] = [];
  for (const arg of args.slice(0, -1)) {
    if (Node.isObjectLiteralExpression(arg)) {
      for (const hook of ROUTE_HOOKS) {
        const value = objectProp(arg, hook);
        if (!value) continue;
        if (Node.isArrayLiteralExpression(value)) middleware.push(...value.getElements());
        else middleware.push(value);
      }
    } else if (Node.isArrayLiteralExpression(arg)) {
      middleware.push(...arg.getElements());
    } else {
      middleware.push(arg);
    }
  }
  for (const arg of middleware) {
    const check = middlewareStop(arg, hono);
    if (check) guards.push(stopGuard(check, ctx));
  }
  const handler = handlerFunction(args[args.length - 1]);
  const top = handler ? stopAtTop(handler, hono) : { check: null, firstCalls: [] };
  if (top.check) guards.push(stopGuard(top.check, ctx));
  return { guards, firstCalls: top.firstCalls, ...(top.notRefusing ? { notRefusing: top.notRefusing } : {}) };
}

/**
 * The function that actually handles a route, from whatever was passed as the handler:
 * a function written inline, a name declared in this project, or a wrapper call such
 * as `asyncHandler(async (req, res) => …)`, whose inner function is the real handler.
 * Null when the handler comes from a library or cannot be traced.
 */
export function handlerFunction(arg: Node | undefined): Node | null {
  if (!arg) return null;
  let target = arg;
  while (Node.isAsExpression(target) || Node.isSatisfiesExpression(target) || Node.isParenthesizedExpression(target)) {
    target = target.getExpression();
  }
  if (isFunctionLike(target)) return target;
  if (Node.isCallExpression(target)) {
    // `asyncHandler(async (req, res) => …)` — the wrapped function is the handler.
    const inner = target.getArguments().find((a) => isFunctionLike(a));
    if (inner) return inner;
  }
  return projectFunction(target);
}

/**
 * The checks at the top of a handler that is declared rather than registered — a
 * Next.js `export async function POST()`, an `export const GET = …`, a page component —
 * read with the same stop-the-caller rule as a registered route. Returns the checks
 * found and the names the handler calls first. Also used by Hono OpenAPI handlers,
 * whose second parameter can hand off the request.
 */
export function declarationStops(decl: Node, ctx: DetectorContext, hono = false): { guards: GuardInfo[]; firstCalls: string[]; notRefusing?: string[] } {
  let fn: Node | null = decl;
  if (Node.isVariableDeclaration(decl)) fn = handlerFunction(decl.getInitializer());
  else if (Node.isExportAssignment(decl)) fn = handlerFunction(decl.getExpression());
  if (!fn || !isFunctionLike(fn)) return { guards: [], firstCalls: [] };
  const top = stopAtTop(fn, hono);
  return {
    guards: top.check ? [stopGuard(top.check, ctx)] : [],
    firstCalls: top.firstCalls,
    ...(top.notRefusing ? { notRefusing: top.notRefusing } : {}),
  };
}
