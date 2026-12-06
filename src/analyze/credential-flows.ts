/**
 * @fileoverview Finds credentials that the server hands to the browser while the app
 * runs: a stored API key sent back in a door's response, session tokens passed from a
 * server-rendered page into a client component, a secret returned by a server action.
 *
 * The bar for a problem is a full trace, read from the code without guessing: a value
 * App Atlas knows is a credential, followed through plain assignments, object and list
 * building and `.map`, into something it knows reaches the browser. Anything that
 * changes the value on the way — a hash, a mask, `slice(-4)`, `!!key`, an unknown
 * function — ends the trace, so a key id, a last-four or a "has a key" flag never reads
 * as a credential. When the trace holds but App Atlas can't name the door it leaves by,
 * the finding is a "couldn't tell" rather than a problem.
 *
 * Objects are read field by field in the order JavaScript builds them, so a later field
 * replaces an earlier one (`{ ...row, apiKey: mask(row.apiKey) }` carries no key). Every
 * credential a value carries is kept: a response holding two keys is two findings, each
 * with its own approval.
 */
import path from 'node:path';
import { ts } from 'ts-morph';
import { redactSecrets } from '../model/report.js';
import type { SecretFinding, SentCredential } from '../model/types.js';
import { maskNearCredential } from './source-literals.js';

/** One parsed source file, as `browser-secrets.ts` reads it. */
export interface FlowSource {
  path: string;
  source: ts.SourceFile;
  /** Starts with `'use client'`. */
  client: boolean;
  /** Starts with `'use server'`: every export is a server action. */
  useServer: boolean;
  /** Runs only on the server: `'use server'`, `server-only`, or an API/server folder. */
  server: boolean;
}

/** A door the analyzer found, reduced to what tying a response to it needs. */
export interface FlowDoor {
  path: string;
  line: number;
  /** How the report reads the door aloud (`POST /api/x`, `/settings page`). */
  title: string;
  kind: 'http-route' | 'server-action' | 'page';
}

/** What this module needs from the caller. */
export interface FlowInput {
  files: Map<string, FlowSource>;
  /** Files that ship to the browser (client components and everything they import). */
  browser: Set<string>;
  /** Resolves an import in `from` to a project file, or undefined for a package. */
  resolve: (from: string, spec: string) => string | undefined;
  /** Tells whether an environment variable's name is a secret's (`OPENAI_API_KEY`). */
  secretEnv: (name: string) => boolean;
  doors: FlowDoor[];
}

interface Traced {
  credential: SentCredential;
  /** What it is called where it was read, for the finding's name: `apiKey`, `token`. */
  name: string;
  /** A single value, an object holding one, or a list of them. */
  shape: 'value' | 'object' | 'list';
  /** Where the credential was read (the decrypt call, the `.token` read, the env read). */
  sites: ts.Node[];
  /**
   * For an object (or a list of objects): the field the credential sits in, when App Atlas
   * built that object and knows (`{ apiKey: … }`). A later field of the same name replaces
   * it, so `{ ...row, apiKey: mask(row.apiKey) }` no longer carries the plain key.
   */
  field?: string;
  /** What sits in `field` itself: the key alone, an object holding keys, or a list. */
  fieldShape?: 'value' | 'object' | 'list';
}

/** Every credential a value carries, each once. An empty list means App Atlas can't show it carries one. */
type Hits = Traced[];

/** Drops repeats of the same credential reaching the same place by the same route. */
function distinct(hits: Hits): Hits {
  const seen = new Set<string>();
  return hits.filter((hit) => {
    const key = `${hit.credential.kind}|${hit.credential.envName ?? ''}|${hit.name}|${hit.shape}|${hit.field ?? ''}|${hit.sites.map((site) => site.pos).join(',')}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** A property or element name written plainly (`apiKey`, `'api_key'`), or undefined for a computed one. */
function staticName(name: ts.PropertyName | undefined): string | undefined {
  if (!name) return undefined;
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name) || ts.isPrivateIdentifier(name)) return name.text;
  return undefined;
}

/** Property names that are about a credential without being one: ids, hashes, masks, flags. */
const NOT_A_CREDENTIAL = /(?:hash|digest|_?ids?$|Ids?$|mask|last_?(?:4|four)|first_?(?:4|four)|prefix|suffix|preview|hint|length|count|type$|name$|expir|created|updated|status|^has|^is[A-Z_]|encrypted|cipher|salt|label|url$|_at$|At$)/i;
/** A session's own token, or one that renews it. */
const SESSION_TOKEN = /^(?:token|session_?token|refresh_?token)$/i;
/** A provider's token kept for a user (an OAuth account row). */
const PROVIDER_TOKEN = /^(?:access_?token|refresh_?token|id_?token)$/i;
/** A stored key's column. Passwords are left out: stored ones are almost always hashes. */
const STORED_KEY = /^(?:api_?key|api_?secret|secret(?:_?key)?|private_?key|signing_?secret|webhook_?secret|secret_?access_?key|api_?token|bot_?token)$/i;
/** A name that sounds like something a credential is kept in. */
const CREDENTIAL_WORD = /(?:key|secret|token|credential|password)/i;
/** A read from storage: a query builder, an ORM finder, a raw query. Writes are not reads. */
const STORAGE_READ = /(?:^|[^\w$])(?:db|prisma|supabase|drizzle|knex|sql|pool|kysely|database|DB|env\.DB)\b|\.(?:findFirst|findUnique|findMany|findOne|findById|query|prepare|first|all|execute|from|select|single|maybeSingle|raw)\s*[(<]/;
/** A write: a key just made and shown once to the person who made it is not a stored key leaking. */
const STORAGE_WRITE = /\.(?:insert|create|upsert|update|returning|values|save)\w*\s*[(<]|\b(?:INSERT\s+INTO|UPDATE\s+\w+\s+SET)\b/i;
/** Asking the sign-in library who is calling is not reading a stored row. */
const AUTH_READ = /\.auth\b|\bauth\s*\(|getSession|getServerSession|getUser\b|currentUser|requireSession|requireUser/;
/** The language's own objects, whose `.all(`/`.from(` are not database reads. */
const BUILT_INS = new Set(['Promise', 'Array', 'Object', 'Buffer', 'JSON', 'Math', 'Date', 'Number', 'String', 'Map', 'Set', 'URL', 'crypto', 'Response', 'Headers']);
/** One-time-code secrets go to the person enrolling their authenticator app, on purpose. */
const ENROLLMENT = /totp|otp|mfa|two_?factor|2fa|recovery|backup/i;
/** Callbacks whose parameter is one element of the list they are called on. */
const ITERATE = new Set(['map', 'flatMap', 'forEach', 'filter', 'find', 'findLast', 'some', 'every', 'reduce']);
/** List methods that hand back elements of the same list. */
const KEEPS_LIST = new Set(['filter', 'sort', 'toSorted', 'reverse', 'toReversed', 'slice', 'concat', 'flat']);
/** Response helpers' receivers: Hono's `c`, Express's `res`, Fastify's `reply`, and the like. */
const RESPONDER = /^(?:c|ctx|context|res|resp|response|reply)$/;
/** The methods on those receivers that send a body back: `c.json(body)`, `res.send(body)`. */
const RESPONSE_METHODS = new Set(['json', 'send', 'text', 'jsonp', 'end', 'body']);
/** Web-standard responses: `Response.json(body)`, `new NextResponse(JSON.stringify(body))`. */
const RESPONSE_CLASSES = new Set(['Response', 'NextResponse']);

/** The expression under any wrapping that leaves its value alone: parentheses, `await`, type casts. */
function stripped(node: ts.Expression): ts.Expression {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current) ||
      ts.isSatisfiesExpression(current) || ts.isTypeAssertionExpression(current) || ts.isAwaitExpression(current)) {
    current = current.expression;
  }
  return current;
}

function isFunctionLike(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node);
}

function propertyName(node: ts.Expression): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
  return undefined;
}

function calleeName(call: ts.CallExpression): string | undefined {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return undefined;
}

/** The variable a name refers to at this point, found by walking out through enclosing scopes. */
function declarationOf(id: ts.Identifier): ts.Node | undefined {
  const name = id.text;
  const binds = (pattern: ts.BindingName): ts.Node | undefined => {
    if (ts.isIdentifier(pattern)) return pattern.text === name ? pattern : undefined;
    for (const element of pattern.elements) {
      if (ts.isOmittedExpression(element)) continue;
      const hit = binds(element.name);
      if (hit) return hit;
    }
    return undefined;
  };
  for (let scope: ts.Node | undefined = id.parent; scope; scope = scope.parent) {
    if (isFunctionLike(scope)) {
      for (const parameter of scope.parameters) {
        const hit = binds(parameter.name);
        if (hit) return hit;
      }
    }
    if ((ts.isForOfStatement(scope) || ts.isForInStatement(scope)) && ts.isVariableDeclarationList(scope.initializer)) {
      for (const declaration of scope.initializer.declarations) {
        const hit = binds(declaration.name);
        if (hit) return hit;
      }
    }
    const statements = ts.isSourceFile(scope) || ts.isBlock(scope) || ts.isModuleBlock(scope) || ts.isCaseClause(scope)
      ? scope.statements : undefined;
    if (!statements) continue;
    for (const statement of statements) {
      if (statement.pos > id.pos) break;
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        const hit = binds(declaration.name);
        if (hit) return hit;
      }
    }
  }
  return undefined;
}

/**
 * The variable declaration a bound name belongs to, the property it takes out of the
 * value (`const { apiKey } = row`), and whether it takes one element of a list
 * (`const [first] = rows`).
 */
function bindingSource(bound: ts.Node): { declaration: ts.VariableDeclaration; property?: string; element?: boolean } | undefined {
  let property: string | undefined;
  let element = false;
  let node: ts.Node = bound;
  while (node.parent && ts.isBindingElement(node.parent)) {
    const binding = node.parent;
    const pattern = binding.parent;
    if (ts.isObjectBindingPattern(pattern)) {
      const key = binding.propertyName ?? binding.name;
      if (property === undefined && (ts.isIdentifier(key) || ts.isStringLiteralLike(key))) property = key.text;
    } else element = true;
    node = pattern;
  }
  return node.parent && ts.isVariableDeclaration(node.parent) ? { declaration: node.parent, property, element } : undefined;
}

/** How many calls into the project's own functions one trace may follow. */
const MAX_HOPS = 2;

/** A top-level function in a file, by name: `function f() {}` or `const f = async () => {}`. */
function functionNamed(source: ts.SourceFile, name: string, mustExport: boolean): ts.FunctionLikeDeclaration | undefined {
  const isExported = (node: ts.Node) => ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name && statement.body) {
      if (!mustExport || isExported(statement)) return statement;
    }
    if (ts.isVariableStatement(statement) && (!mustExport || isExported(statement))) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || declaration.name.text !== name || !declaration.initializer) continue;
        const init = stripped(declaration.initializer);
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) return init;
      }
    }
  }
  return undefined;
}

/**
 * The tracers for every file, so a trace can follow a call into the project's own
 * function — in the same file or imported from another — and read what it returns. Calls
 * into packages are never followed: App Atlas can't see what they hand back.
 */
class TracerPool {
  /** Calls being followed right now; capped at `MAX_HOPS`. */
  hops = 0;
  private tracers = new Map<string, Tracer>();

  constructor(private readonly input: FlowInput) {}

  tracerFor(file: string): Tracer | undefined {
    const parsed = this.input.files.get(file);
    if (!parsed) return undefined;
    let tracer = this.tracers.get(file);
    if (!tracer) {
      tracer = new Tracer(parsed.source, this.input.secretEnv, this);
      this.tracers.set(file, tracer);
    }
    return tracer;
  }

  /** The function a call names, and the expressions it returns, when it is the project's own. */
  functionFor(source: ts.SourceFile, callee: ts.Identifier): { tracer: Tracer; returns: ts.Expression[] } | undefined {
    let file = source.fileName;
    let fn = functionNamed(source, callee.text, false);
    if (!fn) {
      for (const statement of source.statements) {
        if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
        const bindings = statement.importClause?.namedBindings;
        if (!bindings || !ts.isNamedImports(bindings)) continue;
        const element = bindings.elements.find((item) => item.name.text === callee.text);
        if (!element) continue;
        const target = this.input.resolve(source.fileName, statement.moduleSpecifier.text);
        const parsed = target ? this.input.files.get(target) : undefined;
        if (!target || !parsed || parsed.client) return undefined;
        file = target;
        fn = functionNamed(parsed.source, (element.propertyName ?? element.name).text, true);
        break;
      }
    }
    const tracer = fn && this.tracerFor(file);
    if (!fn?.body || !tracer) return undefined;
    return { tracer, returns: ts.isBlock(fn.body) ? returnedExpressions(fn.body) : [fn.body as ts.Expression] };
  }
}

/**
 * Follows values inside one file. Every answer is cached per expression, and a value that
 * refers back to itself stops the trace rather than looping.
 */
class Tracer {
  private cache = new Map<ts.Node, Hits>();
  private open = new Set<ts.Node>();

  constructor(
    private readonly source: ts.SourceFile,
    private readonly secretEnv: (name: string) => boolean,
    private readonly pool?: TracerPool,
  ) {}

  /**
   * Every credential an expression carries, each with how it got there; empty when App
   * Atlas can't show it carries one. A response holding two keys yields both.
   */
  trace(node: ts.Expression): Hits {
    if (this.cache.has(node)) return this.cache.get(node)!;
    if (this.open.has(node) || this.open.size > 40) return [];
    this.open.add(node);
    const result = distinct(this.read(node));
    this.open.delete(node);
    // Inside a followed call the answer may have been cut short by the hop limit, so
    // only answers reached from the top are remembered.
    if (!this.pool || this.pool.hops === 0) this.cache.set(node, result);
    return result;
  }

  private read(raw: ts.Expression): Hits {
    const node = stripped(raw);
    if (node !== raw) return this.trace(node);
    if (ts.isIdentifier(node)) return this.identifier(node);
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const name = propertyName(node);
      return name === undefined ? [] : this.property(node.expression, name, node);
    }
    if (ts.isCallExpression(node)) return this.call(node);
    if (ts.isObjectLiteralExpression(node)) return this.objectFields(node);
    if (ts.isArrayLiteralExpression(node)) {
      return node.elements.flatMap((element) => this.trace(ts.isSpreadElement(element) ? element.expression : element))
        .map((hit) => ({ ...hit, shape: 'list' as const, credential: { ...hit.credential, many: true } }));
    }
    if (ts.isConditionalExpression(node)) return [...this.trace(node.whenTrue), ...this.trace(node.whenFalse)];
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) return [...this.trace(node.left), ...this.trace(node.right)];
      if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.CommaToken) return this.trace(node.right);
      if (op === ts.SyntaxKind.PlusToken) return values([...this.trace(node.left), ...this.trace(node.right)]);
      return [];
    }
    if (ts.isTemplateExpression(node)) return values(node.templateSpans.flatMap((span) => this.trace(span.expression)));
    return [];
  }

  /**
   * The credentials an object built here carries, read field by field in order, the way
   * JavaScript builds it: a later field of the same name replaces an earlier one, including
   * one a spread brought in. So `{ ...row, apiKey: mask(row.apiKey) }` carries no key, and
   * `{ apiKey: mask(row.apiKey), ...row }` carries the row's plain key. A spread of
   * something whose fields App Atlas doesn't know is never assumed to replace anything.
   */
  private objectFields(node: ts.ObjectLiteralExpression): Hits {
    let hits: Hits = [];
    for (const property of node.properties) {
      if (ts.isSpreadAssignment(property)) {
        hits.push(...this.trace(property.expression).map((hit) => ({ ...hit, shape: hit.shape === 'list' ? 'list' as const : 'object' as const })));
        continue;
      }
      const key = staticName(property.name);
      if (key !== undefined) hits = hits.filter((hit) => hit.field !== key);
      const found = ts.isPropertyAssignment(property) ? this.trace(property.initializer)
        : ts.isShorthandPropertyAssignment(property) ? this.identifier(property.name) : [];
      hits.push(...found.map((hit) => ({ ...hit, shape: hit.shape === 'list' ? 'list' as const : 'object' as const, field: key, fieldShape: hit.shape })));
    }
    return hits;
  }

  private identifier(id: ts.Identifier): Hits {
    const bound = declarationOf(id);
    if (!bound) return [];
    if (ts.isParameter(bound.parent) || (ts.isBindingElement(bound.parent) && this.parameterOf(bound))) {
      return this.element(bound);
    }
    const from = bindingSource(bound);
    if (!from?.declaration.initializer) {
      // `for (const row of rows)`: one element of the list.
      const loop = from?.declaration.parent?.parent;
      if (loop && ts.isForOfStatement(loop)) return elements(this.trace(loop.expression));
      return [];
    }
    const init = from.declaration.initializer;
    if (from.property !== undefined) return this.property(init, from.property, undefined);
    const hits = this.trace(init);
    return from.element ? elements(hits) : hits;
  }

  private parameterOf(bound: ts.Node): ts.ParameterDeclaration | undefined {
    for (let node: ts.Node | undefined = bound.parent; node; node = node.parent) {
      if (ts.isParameter(node)) return node;
      if (!ts.isBindingElement(node) && !ts.isObjectBindingPattern(node) && !ts.isArrayBindingPattern(node)) return undefined;
    }
    return undefined;
  }

  /** A callback's parameter is one element of the list it is called on (`sessions.map((s) => …)`). */
  private element(bound: ts.Node): Hits {
    const parameter = ts.isParameter(bound.parent) ? bound.parent : this.parameterOf(bound);
    const fn = parameter?.parent;
    if (!fn || !isFunctionLike(fn) || fn.parameters[0] !== parameter) return [];
    const call = fn.parent;
    if (!call || !ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) return [];
    if (!ITERATE.has(call.expression.name.text)) return [];
    return elements(this.trace(call.expression.expression).filter((hit) => hit.shape === 'list'));
  }

  /** Whether an expression is a sign-in session, or one of a list of them, by how the code names it. */
  private sessionish(node: ts.Expression, depth = 0): { many: boolean } | null {
    const expr = stripped(node);
    if (depth > 6) return null;
    if (ts.isIdentifier(expr)) {
      const bound = declarationOf(expr);
      const parameter = bound && (ts.isParameter(bound.parent) ? bound.parent : this.parameterOf(bound));
      if (parameter && isFunctionLike(parameter.parent) && parameter.parent.parameters[0] === parameter) {
        const call = parameter.parent.parent;
        if (call && ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && ITERATE.has(call.expression.name.text)) {
          const list = this.sessionish(call.expression.expression, depth + 1);
          if (list) return { many: true };
        }
      }
      if (/session/i.test(expr.text) && !/sessions?_?id|sessionIds?/i.test(expr.text)) {
        if (bound && ts.isVariableDeclaration(bound.parent) && bound.parent.initializer) {
          const init = stripped(bound.parent.initializer);
          if (ts.isCallExpression(init) && ts.isPropertyAccessExpression(init.expression) && KEEPS_LIST.has(init.expression.name.text)) {
            return this.sessionish(init.expression.expression, depth + 1) ?? { many: /sessions/i.test(expr.text) };
          }
        }
        return { many: /sessions/i.test(expr.text) };
      }
      return null;
    }
    if (ts.isPropertyAccessExpression(expr)) {
      if (/^sessions?$|Sessions?$/.test(expr.name.text)) return { many: /sessions$/i.test(expr.name.text) };
      return null;
    }
    if (ts.isElementAccessExpression(expr)) return this.sessionish(expr.expression, depth + 1) ? { many: false } : null;
    if (ts.isArrayLiteralExpression(expr)) {
      return expr.elements.some((element) => this.sessionish(ts.isSpreadElement(element) ? element.expression : element, depth + 1))
        ? { many: true } : null;
    }
    if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression) && KEEPS_LIST.has(expr.expression.name.text)) {
      return this.sessionish(expr.expression.expression, depth + 1);
    }
    return null;
  }

  /** Whether an expression is a row read from storage (not one just written), or one of a list of them. */
  private storedRow(node: ts.Expression, depth = 0): boolean {
    const expr = stripped(node);
    if (depth > 6) return false;
    if (ts.isIdentifier(expr)) {
      const bound = declarationOf(expr);
      if (!bound) return false;
      const parameter = ts.isParameter(bound.parent) ? bound.parent : this.parameterOf(bound);
      if (parameter) {
        const fn = parameter.parent;
        const call = isFunctionLike(fn) && fn.parameters[0] === parameter ? fn.parent : undefined;
        return !!call && ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) &&
          ITERATE.has(call.expression.name.text) && this.storedRow(call.expression.expression, depth + 1);
      }
      const from = bindingSource(bound);
      if (from?.declaration.initializer) return this.storedRow(from.declaration.initializer, depth + 1);
      const loop = from?.declaration.parent?.parent;
      return !!loop && ts.isForOfStatement(loop) && this.storedRow(loop.expression, depth + 1);
    }
    if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
      // `result.rows`, `data[0]`, `rows.results`: still the rows that were read.
      return this.storedRow(expr.expression, depth + 1);
    }
    if (ts.isCallExpression(expr)) {
      if (ts.isPropertyAccessExpression(expr.expression) && KEEPS_LIST.has(expr.expression.name.text) &&
          this.storedRow(expr.expression.expression, depth + 1)) return true;
      // A project helper that is handed the database (`getSettings(db, id)`) may mask or
      // drop the key before returning; its returns are followed instead (`call`), never assumed.
      if (ts.isIdentifier(expr.expression)) return false;
      // `Promise.all(…)`, `Array.from(…)`, `Buffer.from(…)` look like `.all(` and `.from(`.
      let root: ts.Expression = expr.expression;
      while (ts.isPropertyAccessExpression(root) || ts.isCallExpression(root) || ts.isElementAccessExpression(root)) root = root.expression;
      if (ts.isIdentifier(root) && BUILT_INS.has(root.text)) return false;
      const text = expr.getText(this.source);
      return STORAGE_READ.test(text) && !STORAGE_WRITE.test(text) && !AUTH_READ.test(text);
    }
    if (ts.isTaggedTemplateExpression(expr)) {
      const text = expr.getText(this.source);
      return /^sql\b|\.sql\b/.test(expr.tag.getText(this.source)) && !STORAGE_WRITE.test(text);
    }
    return false;
  }

  /** `receiver.name`: a credential named so, or a field of something already traced. */
  private property(receiver: ts.Expression, name: string, at: ts.Node | undefined): Hits {
    const site = at ?? receiver;
    if (NOT_A_CREDENTIAL.test(name)) return [];
    const recv = stripped(receiver);
    // A secret environment variable: `process.env.X`, `import.meta.env.X`, a Worker's `c.env.X`.
    const envReceiver = recv.getText(this.source);
    if (/^[A-Z][A-Z0-9_]*$/.test(name) && /(?:^|\.)env$/.test(envReceiver) && this.secretEnv(name)) {
      return [{ credential: { kind: 'env-key', envName: name }, name, shape: 'value', sites: [site] }];
    }
    if (SESSION_TOKEN.test(name)) {
      const session = this.sessionish(recv);
      if (session) return [{ credential: { kind: 'session-token', many: session.many }, name, shape: 'value', sites: [site] }];
    }
    if (PROVIDER_TOKEN.test(name) && /account/i.test(envReceiver) && this.storedRow(recv)) {
      return [{ credential: { kind: 'provider-token' }, name, shape: 'value', sites: [site] }];
    }
    if (STORED_KEY.test(name) && this.storedRow(recv)) {
      return [{ credential: { kind: 'stored-key' }, name, shape: 'value', sites: [site] }];
    }
    // A field of an object built right here: what ends up in that field, after every
    // later field and spread has had its say. It keeps the name it had where it was read.
    const literal = this.objectLiteral(recv);
    if (literal) {
      return this.objectFields(literal).filter((hit) => hit.field === name)
        .map((hit) => ({ ...hit, shape: hit.fieldShape ?? 'value', field: undefined, fieldShape: undefined }));
    }
    // A field of something already known to hold credentials (a decrypted set of secrets,
    // a helper's return value), named by the field the code reads. When App Atlas knows
    // which field holds the credential, only that field does; otherwise any key-named one.
    if (!CREDENTIAL_WORD.test(name)) return [];
    return this.trace(recv)
      .filter((holder) => holder.shape === 'object' && (holder.field === undefined || holder.field === name))
      .map((holder) => ({ ...holder, name, shape: holder.fieldShape ?? 'value', field: undefined, fieldShape: undefined }));
  }

  private objectLiteral(node: ts.Expression, depth = 0): ts.ObjectLiteralExpression | undefined {
    const expr = stripped(node);
    if (ts.isObjectLiteralExpression(expr)) return expr;
    if (depth > 4 || !ts.isIdentifier(expr)) return undefined;
    const bound = declarationOf(expr);
    const declaration = bound && ts.isVariableDeclaration(bound.parent) ? bound.parent : undefined;
    return declaration?.initializer ? this.objectLiteral(declaration.initializer, depth + 1) : undefined;
  }

  private call(node: ts.CallExpression): Hits {
    const name = calleeName(node) ?? '';
    // Decrypting something stored under a key's name: the plain key comes out.
    const args = node.arguments.map((arg) => arg.getText(this.source)).join(' ');
    if (/decrypt/i.test(name) && (CREDENTIAL_WORD.test(name) || CREDENTIAL_WORD.test(args)) && !ENROLLMENT.test(`${name} ${args}`)) {
      const many = /(?:secrets|credentials|keys|tokens)$/i.test(name);
      const secret = /secret/i.test(`${name} ${args}`) && !/key/i.test(`${name} ${args}`);
      return [{
        credential: { kind: 'stored-key', ...(secret ? { secret } : {}), ...(many ? { many } : {}) },
        name: secret ? 'decrypted secret' : 'decrypted key',
        shape: many ? 'object' : 'value',
        sites: [node],
      }];
    }
    if ((name === 'stringify' && node.expression.getText(this.source) === 'JSON.stringify') || (name === 'String' && ts.isIdentifier(node.expression))) {
      return node.arguments[0] ? this.trace(node.arguments[0]) : [];
    }
    // The project's own function (`loadProviderCredentials(db, id)`): what it returns.
    if (ts.isIdentifier(node.expression) && this.pool && this.pool.hops < MAX_HOPS) {
      const target = this.pool.functionFor(this.source, node.expression);
      if (target) {
        this.pool.hops++;
        try {
          return target.returns.flatMap((expression) => target.tracer.trace(expression));
        } finally {
          this.pool.hops--;
        }
      }
      return [];
    }
    if (!ts.isPropertyAccessExpression(node.expression)) return [];
    const receiver = node.expression.expression;
    if (name === 'map' || name === 'flatMap') {
      const callback = node.arguments[0];
      if (!callback || !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) return [];
      const returned = ts.isBlock(callback.body) ? returnedExpressions(callback.body) : [callback.body];
      return returned.flatMap((expression) => this.trace(expression))
        .map((hit) => ({ ...hit, shape: 'list' as const, credential: { ...hit.credential, many: true } }));
    }
    if (KEEPS_LIST.has(name) || name === 'find' || name === 'findLast' || name === 'at') {
      const lists = this.trace(receiver).filter((hit) => hit.shape === 'list');
      return KEEPS_LIST.has(name) ? lists : elements(lists);
    }
    if (name === 'toString' || name === 'trim') return values(this.trace(receiver));
    return [];
  }
}

/** The hits that are a single value (text glued onto a key is still the key); objects and lists are dropped. */
function values(hits: Hits): Hits {
  return hits.filter((hit) => hit.shape === 'value').map((hit) => ({ ...hit, field: undefined, fieldShape: undefined }));
}

/** One element of each list: `rows[0]`, `for (const row of rows)`, a `.map` callback's parameter. */
function elements(hits: Hits): Hits {
  return hits.map((hit) => ({ ...hit, shape: 'object' as const }));
}

/** The expressions a function body returns, without looking into functions nested in it. */
function returnedExpressions(body: ts.Node): ts.Expression[] {
  const out: ts.Expression[] = [];
  const visit = (node: ts.Node): void => {
    if (isFunctionLike(node) || ts.isClassLike(node)) return;
    if (ts.isReturnStatement(node) && node.expression) out.push(node.expression);
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(body, visit);
  return out;
}

function lineOf(source: ts.SourceFile, node: ts.Node): number {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

/** Longest code line a saved receipt carries; past this it is cut with an ellipsis. */
const MAX_CODE = 160;

/**
 * The code shown for each line of a credential's trace. Written text near the credential
 * is hidden first (`maskNearCredential`: a fallback beside the key, text glued onto it),
 * then anything that looks like a key's value is blanked on the whole line, and only then
 * is the line shortened — cutting first could leave half a key that no longer looks like one.
 */
function receiptCode(sites: { line: number; source: ts.SourceFile }[]): string[] {
  const masked = new Map<ts.SourceFile, string[]>();
  for (const { source } of sites) {
    if (masked.has(source)) continue;
    const lines = new Set(sites.filter((site) => site.source === source).map((site) => site.line));
    masked.set(source, maskNearCredential(source, lines).split('\n'));
  }
  return sites.map(({ line, source }) => {
    const text = redactSecrets(masked.get(source)![line - 1]?.trim() ?? '');
    return text.length > MAX_CODE ? `${text.slice(0, MAX_CODE - 1)}…` : text;
  });
}

/** The body passed to a response helper, if this call sends one: `c.json(x)`, `res.status(200).send(x)`, `NextResponse.json(x)`. */
function responseBody(node: ts.Node, jsonHelpers: Set<string>): ts.Expression | undefined {
  if (ts.isCallExpression(node) && node.arguments.length) {
    const callee = node.expression;
    if (ts.isIdentifier(callee) && jsonHelpers.has(callee.text)) return node.arguments[0];
    if (ts.isPropertyAccessExpression(callee) && RESPONSE_METHODS.has(callee.name.text)) {
      let root: ts.Expression = callee.expression;
      while (ts.isCallExpression(root) && ts.isPropertyAccessExpression(root.expression)) root = root.expression.expression;
      if (ts.isIdentifier(root) && (RESPONDER.test(root.text) || (RESPONSE_CLASSES.has(root.text) && callee.name.text === 'json'))) {
        return node.arguments[0];
      }
    }
  }
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && RESPONSE_CLASSES.has(node.expression.text) && node.arguments?.length) {
    return node.arguments[0];
  }
  return undefined;
}

/** `json` imported from a framework that turns it into a response (SvelteKit, Remix, React Router). */
function jsonHelpers(source: ts.SourceFile): Set<string> {
  const out = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (!/^(?:@sveltejs\/kit|@remix-run\/[\w-]+|react-router|@react-router\/[\w-]+)$/.test(statement.moduleSpecifier.text)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) if ((element.propertyName ?? element.name).text === 'json') out.add(element.name.text);
  }
  return out;
}

/**
 * The door a piece of code belongs to: walking out from it, the first enclosing function
 * whose span (with the route registration it is passed to) holds exactly one door. A
 * span holding several doors is a router, not a handler, so the walk stops there.
 */
function doorFor(node: ts.Node, source: ts.SourceFile, doors: FlowDoor[]): FlowDoor | undefined {
  if (!doors.length) return undefined;
  for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
    if (!isFunctionLike(current)) continue;
    let start: ts.Node = current;
    if (current.parent && ts.isCallExpression(current.parent)) start = current.parent;
    else if (current.parent && ts.isVariableDeclaration(current.parent)) start = current.parent.parent.parent;
    const from = lineOf(source, start);
    const to = source.getLineAndCharacterOfPosition(current.getEnd()).line + 1;
    const inside = doors.filter((door) => door.line >= from && door.line <= to);
    if (inside.length === 1) return inside[0];
    if (inside.length > 1) return undefined;
  }
  return undefined;
}

/** The function a `return` belongs to. */
function enclosingFunction(node: ts.Node): ts.FunctionLikeDeclaration | undefined {
  for (let current = node.parent; current; current = current.parent) if (isFunctionLike(current)) return current;
  return undefined;
}

/** Whether a function is exported from its file, which in a `'use server'` file makes it a server action. */
function exported(fn: ts.FunctionLikeDeclaration): boolean {
  const exportedNode = (node: ts.Node) => ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
  if (ts.isFunctionDeclaration(fn)) return exportedNode(fn);
  const declaration = fn.parent;
  if (declaration && ts.isVariableDeclaration(declaration)) return exportedNode(declaration.parent.parent);
  return !!declaration && ts.isExportAssignment(declaration);
}

function hasUseServer(fn: ts.FunctionLikeDeclaration): boolean {
  const body = fn.body;
  if (!body || !ts.isBlock(body)) return false;
  const first = body.statements[0];
  return !!first && ts.isExpressionStatement(first) && ts.isStringLiteral(first.expression) && first.expression.text === 'use server';
}

/** The client components this file imports, by the local name it renders them as. */
function clientImports(file: FlowSource, input: FlowInput): Map<string, string> {
  const out = new Map<string, string>();
  for (const statement of file.source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const clause = statement.importClause;
    if (!clause || clause.isTypeOnly) continue;
    const target = input.resolve(file.path, statement.moduleSpecifier.text);
    if (!target || !input.files.get(target)?.client) continue;
    if (clause.name) out.set(clause.name.text, target);
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) if (!element.isTypeOnly) out.set(element.name.text, target);
    }
  }
  return out;
}

/** A finding's name: the env variable, or what the code calls the value. */
function findingName(traced: Traced): string {
  if (traced.credential.kind === 'env-key') return traced.credential.envName!;
  return traced.name;
}

/**
 * Reads every server file for credentials handed to the browser. Returns `sent-to-browser`
 * findings: tied to a door they are problems, otherwise couldn't-tells (see `door`).
 * One finding per credential per door (the key `atlas.json` approvals use).
 *
 * Runs once per analysis, after the doors are known (so a response can be tied to the door
 * that sends it) and before the report is built. Session tokens count only as a list —
 * every session's token, which is what a "your devices" page leaks — because a single
 * token handed back to the person it belongs to is how sign-in normally works.
 */
export function readCredentialFlows(input: FlowInput): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const doorsByFile = new Map<string, FlowDoor[]>();
  for (const door of input.doors) {
    const list = doorsByFile.get(door.path) ?? [];
    list.push(door);
    doorsByFile.set(door.path, list);
  }
  const pool = new TracerPool(input);
  for (const file of input.files.values()) {
    if (file.client || input.browser.has(file.path)) continue;
    if (/(?:^|\/)(?:__tests__|tests?|e2e|fixtures?|mocks?|__mocks__)\/|\.(?:test|spec|stories)\.[cm]?[jt]sx?$/i.test(file.path)) continue;
    const { source } = file;
    const tracer = pool.tracerFor(file.path)!;
    const doors = doorsByFile.get(file.path) ?? [];
    const helpers = jsonHelpers(source);
    const clients = /\.[jt]sx$/i.test(file.path) ? clientImports(file, input) : new Map<string, string>();
    const seen = new Set<string>();
    // Each credential that leaves by one door is its own finding: a response that holds two
    // keys is two findings, so approving one never covers the other. The same credential
    // read in two places on the way out is one finding whose trace shows both reads.
    const addAll = (hits: Hits, sink: ts.Node, via: NonNullable<SecretFinding['via']>, door: FlowDoor | undefined, component?: string) => {
      const byName = new Map<string, Traced>();
      for (const hit of hits) {
        // One session's own token, handed back to that session, is how sign-in works.
        if (hit.credential.kind === 'session-token' && !hit.credential.many) continue;
        const name = findingName(hit);
        const earlier = byName.get(name);
        byName.set(name, earlier ? { ...earlier, sites: [...earlier.sites, ...hit.sites] } : hit);
      }
      for (const traced of byName.values()) add(traced, sink, via, door, component);
    };
    const add = (traced: Traced, sink: ts.Node, via: NonNullable<SecretFinding['via']>, door: FlowDoor | undefined, component?: string) => {
      const at = (node: ts.Node) => {
        const home = node.getSourceFile();
        return { path: home.fileName, line: lineOf(home, node), source: home };
      };
      // Read in the order a person follows it: where the credential is read (possibly in
      // a helper in another file), where it leaves, then the door. The finding itself sits
      // on the door's line when it has one.
      const reads = traced.sites.map(at).sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
      const doorSite = door && door.path === file.path ? { path: file.path, line: door.line, source } : undefined;
      const sites = [...reads, at(sink), ...(doorSite ? [doorSite] : [])]
        .filter((site, i, all) => all.findIndex((other) => other.path === site.path && other.line === site.line) === i);
      const line = doorSite?.line ?? (sites.find((site) => site.path === file.path) ?? at(sink)).line;
      // The same key the report's item and an `atlas.json` approval use: the door and the credential.
      const key = `${door?.title ?? `${file.path}:${line}`}#${findingName(traced)}`;
      if (seen.has(key)) return;
      seen.add(key);
      findings.push({
        name: findingName(traced),
        kind: 'sent-to-browser',
        path: file.path,
        line,
        credential: traced.credential,
        via,
        ...(door ? { door: door.title } : {}),
        ...(component ? { component } : {}),
        trace: receiptCode(sites).map((code, i) => ({ path: sites[i].path, line: sites[i].line, code })),
      });
    };
    const visit = (node: ts.Node): void => {
      const body = responseBody(node, helpers);
      if (body) {
        addAll(tracer.trace(body), node, 'response', doorFor(node, source, doors.filter((door) => door.kind === 'http-route')));
      }
      if (ts.isReturnStatement(node) && node.expression) {
        const fn = enclosingFunction(node);
        if (fn && (hasUseServer(fn) || (file.useServer && exported(fn)))) {
          addAll(tracer.trace(node.expression), node, 'server-action', doorFor(node, source, doors.filter((door) => door.kind === 'server-action')));
        }
      }
      if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && ts.isIdentifier(node.tagName) && clients.has(node.tagName.text)) {
        for (const attribute of node.attributes.properties) {
          const expression = ts.isJsxAttribute(attribute)
            ? attribute.initializer && ts.isJsxExpression(attribute.initializer) ? attribute.initializer.expression : undefined
            : attribute.expression;
          if (expression) addAll(tracer.trace(expression), attribute, 'client-props', doorFor(node, source, doors.filter((door) => door.kind === 'page')), node.tagName.text);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return findings.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.name.localeCompare(b.name));
}

/**
 * Finds the project file an import points at, the way a bundler would: a relative path
 * or an `@/`/`~/` alias (under `src/`, else the root), with the extensions and `index`
 * files it tries. Undefined for a package, which App Atlas doesn't follow into.
 */
export function resolveFrom(files: { has(path: string): boolean }, from: string, spec: string, aliases: [string, string][] = [['@/', 'src/'], ['~/', 'src/']]): string | undefined {
  let base: string | null = null;
  if (spec.startsWith('.')) base = path.posix.join(path.posix.dirname(from), spec);
  else {
    for (const [alias, folder] of aliases) {
      if (!spec.startsWith(alias)) continue;
      for (const candidate of [folder, '']) {
        const hit = resolveFrom(files, '', `./${candidate}${spec.slice(alias.length)}`, []);
        if (hit) return hit;
      }
    }
  }
  if (!base) return undefined;
  const ext = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs'];
  // TypeScript written as ES modules imports `./db.js` and means `./db.ts`.
  const typed = /\.m?jsx?$/.test(base) ? [base.replace(/\.(m?)js(x?)$/, '.$1ts$2')] : [];
  return [base, ...typed, ...ext.map((suffix) => base + suffix), ...ext.map((suffix) => `${base}/index${suffix}`)]
    .find((candidate) => files.has(candidate));
}
