/**
 * @fileoverview Finds where a Next.js handler refuses callers without a verified
 * sign-in and points out refusals based only on an unverified Supabase session.
 */
import { Node, SyntaxKind, VariableDeclarationKind } from 'ts-morph';
import type { CallExpression, ThrowStatement } from 'ts-morph';
import type { GuardInfo } from '../../model/types.js';
import { literalString } from './ast.js';
import { handlerFunction, projectFunction, stopGuard } from './stops.js';
import type { DetectorContext } from './types.js';
import { relPosix } from '../../util/paths.js';

type SessionValue = { read: CallExpression; field: 'result' | 'data' | 'session' | 'user' | 'id' };
type Value = 'supabase' | 'supabase-user-result' | 'supabase-claims-result'
  | 'user-result' | 'claims-result' | 'identity' | 'claims' | 'auth-context' | 'user-id' | SessionValue;
type Bindings = Map<string, Value>;
type IdentityTest = true | CallExpression | undefined;
type IdentityRefusal = { node: Node; how: string; session?: CallExpression };

function imported(node: Node, module: string, name: string): boolean {
  if (!Node.isIdentifier(node)) return false;
  return node.getSymbol()?.getDeclarations().some((decl) => {
    const entry = Node.isImportSpecifier(decl) ? decl.getImportDeclaration() :
      Node.isImportClause(decl) ? decl.getParent() : undefined;
    if (!entry || !Node.isImportDeclaration(entry) || entry.getModuleSpecifierValue() !== module || entry.isTypeOnly()) return false;
    return Node.isImportSpecifier(decl) ? decl.getName() === name && !decl.isTypeOnly() : name === 'default';
  }) ?? false;
}

function unwrap(node: Node): Node {
  while (Node.isAwaitExpression(node) || Node.isParenthesizedExpression(node)) node = node.getExpression();
  return node;
}

function declarationOf(node: Node): Node | undefined {
  if (!Node.isIdentifier(node)) return undefined;
  const symbol = node.getSymbol();
  const declarations = (symbol?.getAliasedSymbol() ?? symbol)?.getDeclarations();
  return declarations?.length === 1 ? declarations[0] : undefined;
}

function constInitializer(node: Node): Node | undefined {
  const decl = declarationOf(node);
  return decl && Node.isVariableDeclaration(decl) &&
    decl.getVariableStatement()?.getDeclarationKind() === VariableDeclarationKind.Const
    ? decl.getInitializer() : undefined;
}

function identityHelper(node: Node): Node | undefined {
  const decl = declarationOf(node);
  if (decl && Node.isFunctionDeclaration(decl) && !decl.isGenerator() &&
      !decl.getSourceFile().isDeclarationFile()) return decl;
  let init = constInitializer(node);
  if (init && Node.isCallExpression(init) && imported(init.getExpression(), 'react', 'cache') &&
      init.getArguments().length === 1) init = init.getArguments()[0];
  return init && (Node.isArrowFunction(init) || (Node.isFunctionExpression(init) && !init.isGenerator())) ? init : undefined;
}

function betterAuthSession(call: Node): boolean {
  if (!Node.isCallExpression(call)) return false;
  const callee = call.getExpression();
  if (!Node.isPropertyAccessExpression(callee) || callee.getName() !== 'getSession') return false;
  const api = callee.getExpression();
  if (!Node.isPropertyAccessExpression(api) || api.getName() !== 'api') return false;
  const client = constInitializer(api.getExpression());
  if (!client || !Node.isCallExpression(client) || !imported(client.getExpression(), 'better-auth', 'betterAuth')) return false;
  const args = call.getArguments();
  if (args.length !== 1 || !Node.isObjectLiteralExpression(args[0])) return false;
  const properties = args[0].getProperties();
  if (properties.length !== 1 || !Node.isPropertyAssignment(properties[0]) || properties[0].getName() !== 'headers') return false;
  const init = properties[0].getInitializer();
  return Boolean(init && nextRequestReader(unwrap(init), 'headers'));
}

function nextRequestReader(node: Node, name: 'cookies' | 'headers'): boolean {
  return Node.isCallExpression(node) && !node.getArguments().length &&
    imported(node.getExpression(), 'next/headers', name);
}

function statements(fn: Node): Node[] | null {
  if (!Node.isFunctionDeclaration(fn) && !Node.isFunctionExpression(fn) &&
      !Node.isArrowFunction(fn) && !Node.isMethodDeclaration(fn)) return null;
  const body = fn.getBody();
  if (!body) return null;
  return Node.isBlock(body) ? body.getStatements() : [body];
}

function member(value: Value | undefined, name: string): Value | undefined {
  if (typeof value === 'object') {
    const next = { result: 'data', data: 'session', session: 'user', user: 'id', id: undefined } as const;
    const field = next[value.field];
    if (field === name) return { read: value.read, field };
    return undefined;
  }
  if (name === 'data' && value === 'supabase-user-result') return 'user-result';
  if (name === 'data' && value === 'supabase-claims-result') return 'claims-result';
  if (name === 'claims' && value === 'claims-result') return 'claims';
  if (name === 'user' && (value === 'user-result' || value === 'identity')) return 'identity';
  if ((name === 'id' && value === 'identity') || (name === 'sub' && value === 'claims') ||
      (name === 'userId' && value === 'auth-context')) return 'user-id';
  return undefined;
}

function valueOf(node: Node, bindings: Bindings, hops: number, resolved = false): Value | undefined {
  if (Node.isParenthesizedExpression(node)) return valueOf(node.getExpression(), bindings, hops, resolved);
  if (Node.isAwaitExpression(node)) return valueOf(node.getExpression(), bindings, hops, true);
  if (Node.isIdentifier(node)) return bindings.get(node.getText());
  if (Node.isPropertyAccessExpression(node)) return member(valueOf(node.getExpression(), bindings, hops), node.getName());
  if (!Node.isCallExpression(node)) return undefined;
  const callee = node.getExpression();
  if (imported(callee, '@supabase/ssr', 'createServerClient') ||
      imported(callee, '@supabase/auth-helpers-nextjs', 'createServerComponentClient') ||
      imported(callee, '@supabase/auth-helpers-nextjs', 'createRouteHandlerClient')) return 'supabase';
  if (resolved && Node.isPropertyAccessExpression(callee) && !node.getArguments().length) {
    const receiver = callee.getExpression();
    if (Node.isPropertyAccessExpression(receiver) && receiver.getName() === 'auth' &&
        valueOf(receiver.getExpression(), bindings, 0) === 'supabase') {
      if (callee.getName() === 'getUser') return 'supabase-user-result';
      if (callee.getName() === 'getClaims') return 'supabase-claims-result';
      if (callee.getName() === 'getSession') return { read: node, field: 'result' };
    }
  }
  if (resolved && betterAuthSession(node)) return 'identity';
  if (node.getArguments().length) return undefined;
  if (resolved && imported(callee, '@clerk/nextjs/server', 'auth')) return 'auth-context';
  if (resolved && (imported(callee, '@clerk/nextjs/server', 'currentUser') ||
      imported(callee, 'next-auth', 'getServerSession') || authJsReader(callee))) return 'identity';
  if (hops <= 0) return undefined;
  const fn = identityHelper(callee);
  return fn ? helperValue(fn, hops - 1, resolved) : undefined;
}

function authJsReader(callee: Node): boolean {
  if (!Node.isIdentifier(callee)) return false;
  const symbol = callee.getSymbol();
  return (symbol?.getAliasedSymbol() ?? symbol)?.getDeclarations().some((binding) => {
    if (!Node.isBindingElement(binding) || binding.getInitializer()) return false;
    if ((binding.getPropertyNameNode() ?? binding.getNameNode()).getText() !== 'auth') return false;
    const declaration = binding.getParent().getParent();
    if (!Node.isVariableDeclaration(declaration) ||
        declaration.getVariableStatement()?.getDeclarationKind() !== VariableDeclarationKind.Const) return false;
    const init = declaration.getInitializer();
    return init && Node.isCallExpression(init) && imported(init.getExpression(), 'next-auth', 'default');
  }) ?? false;
}

function bind(pattern: Node, value: Value | undefined, bindings: Bindings): void {
  if (Node.isIdentifier(pattern)) {
    bindings.delete(pattern.getText());
    if (value) bindings.set(pattern.getText(), value);
  } else if (Node.isObjectBindingPattern(pattern)) {
    for (const element of pattern.getElements()) {
      if (element.getDotDotDotToken() || element.getInitializer()) continue;
      const name = element.getPropertyNameNode()?.getText() ?? element.getName();
      bind(element.getNameNode(), member(value, name), bindings);
    }
  }
}

function readSetup(statement: Node, bindings: Bindings, hops: number): boolean {
  if (!Node.isVariableStatement(statement) ||
      statement.getDeclarationKind() !== VariableDeclarationKind.Const) return false;
  for (const decl of statement.getDeclarations()) {
    const init = decl.getInitializer();
    const value = init && valueOf(init, bindings, hops);
    const call = init && unwrap(init);
    // Reading the Next.js cookie store is setup for creating the Supabase client.
    if (!value && !(call && nextRequestReader(call, 'cookies'))) return false;
    bind(decl.getNameNode(), value, bindings);
  }
  return true;
}

function logsOnly(node: Node): boolean {
  if (Node.isIfStatement(node)) {
    return !node.getElseStatement() && Node.isIdentifier(node.getExpression()) &&
      logsOnly(node.getThenStatement());
  }
  if (Node.isBlock(node)) return node.getStatements().every(logsOnly);
  if (!Node.isExpressionStatement(node)) return false;
  const expr = node.getExpression();
  return Node.isCallExpression(expr) && /^(?:console\.(?:error|warn|log))$/.test(expr.getExpression().getText()) &&
    expr.getArguments().every((arg) => Node.isIdentifier(arg) || Node.isStringLiteral(arg));
}

function helperValue(fn: Node, hops: number, resolved: boolean): Value | undefined {
  if (!resolved && fn.getFirstChildByKind(SyntaxKind.AsyncKeyword)) return undefined;
  const body = statements(fn);
  if (!body?.length || body.length > 8) return undefined;
  const bindings: Bindings = new Map();
  const result = body.at(-1)!;
  if (!body.slice(0, -1).every((statement) => readSetup(statement, bindings, hops) || logsOnly(statement))) return undefined;
  const target = Node.isReturnStatement(result) ? result.getExpression() : body.length === 1 ? result : undefined;
  return target && valueOf(target, bindings, hops, resolved);
}

function missingIdentity(condition: Node, bindings: Bindings): IdentityTest {
  const expr = unwrap(condition);
  if (Node.isBinaryExpression(expr)) {
    const operator = expr.getOperatorToken().getKind();
    if (operator === SyntaxKind.BarBarToken) {
      // For a signed-out caller the left expression may itself throw. Require a
      // simple left term before relying on the right side to establish the refusal.
      const left = missingIdentity(expr.getLeft(), bindings);
      if (left === true) return true;
      const right = left || Node.isIdentifier(unwrap(expr.getLeft()))
        ? missingIdentity(expr.getRight(), bindings) : undefined;
      return right === true ? true : left ?? right;
    }
    // A loose comparison to null accepts either representation of a missing user.
    if (operator === SyntaxKind.EqualsEqualsToken) {
      if (unwrap(expr.getLeft()).getKind() === SyntaxKind.NullKeyword) return missingValue(expr.getRight(), bindings);
      if (unwrap(expr.getRight()).getKind() === SyntaxKind.NullKeyword) return missingValue(expr.getLeft(), bindings);
    }
  }
  if (Node.isPrefixUnaryExpression(expr) && expr.getOperatorToken() === SyntaxKind.ExclamationToken) {
    return missingValue(expr.getOperand(), bindings);
  }
}

function missingValue(expr: Node, bindings: Bindings): IdentityTest {
  const value = valueOf(expr, bindings, 0);
  if (value === 'identity' || value === 'claims' || value === 'user-id') return true;
  if (typeof value === 'object' && value.field !== 'result' && value.field !== 'data') return value.read;
}

function responseStatus(response: Node): string | undefined {
  if (!Node.isCallExpression(response) && !Node.isNewExpression(response)) return undefined;
  const callee = response.getExpression();
  if (Node.isPropertyAccessExpression(callee) && callee.getName() !== 'json') return undefined;
  const receiver = Node.isPropertyAccessExpression(callee) ? callee.getExpression() : callee;
  if (!globalName(receiver, 'Response') && !imported(receiver, 'next/server', 'NextResponse')) return undefined;
  const options = response.getArguments()[1];
  if (!options || !Node.isObjectLiteralExpression(options)) return undefined;
  const props = options.getProperties();
  if (props.length !== 1 || !Node.isPropertyAssignment(props[0]) || props[0].getName() !== 'status') return undefined;
  const status = props[0].getInitializer()?.getText();
  const payload = response.getArguments()[0];
  if (payload && !formatsError(payload, 2)) return undefined;
  return status === '401' || status === '403' ? status : undefined;
}

function globalName(node: Node, name: string): boolean {
  return Node.isIdentifier(node) && node.getText() === name &&
    (node.getSymbol()?.getDeclarations().every((decl) => decl.getSourceFile().isDeclarationFile()) ?? true);
}

function refusal(branch: Node): { node: Node; how: string } | undefined {
  const body = Node.isBlock(branch) ? branch.getStatements() : [branch];
  const end = body.at(-1);
  if (!end || !body.slice(0, -1).every(logsOnly)) return undefined;
  if (Node.isThrowStatement(end)) return safeThrow(end) ? { node: end, how: 'refuses' } : undefined;
  const call = Node.isReturnStatement(end) || Node.isExpressionStatement(end) ? end.getExpression() : undefined;
  if (!call) return undefined;
  const status = Node.isReturnStatement(end) && responseStatus(call);
  if (status) return { node: end, how: `answers ${status}` };
  if (!Node.isCallExpression(call) || !imported(call.getExpression(), 'next/navigation', 'redirect')) return undefined;
  const target = call.getArguments()[0];
  const text = target && (Node.isTemplateExpression(target) ? target.getTemplateSpans().at(-1)?.getLiteral().getLiteralText() : literalString(target));
  if (!target || !text || !/^\/(?:auth\/)?(?:log-?in|sign-?(?:in|up))(?:[/?#]|$)/i.test(text) ||
      !formatsError(target, 2)) return undefined;
  return { node: end, how: 'redirects to sign-in' };
}

function safeThrow(statement: ThrowStatement): boolean {
  const expr = statement.getExpression();
  if (!expr) return false;
  if (Node.isNewExpression(expr) && globalName(expr.getExpression(), 'Error')) {
    return expr.getArguments().every((argument) => formatsError(argument, 2));
  }
  return formatsError(expr, 2);
}

function blockStatements(node: Node): Node[] {
  return Node.isBlock(node) ? node.getStatements() : [node];
}

function leavesHandler(body: Node[]): boolean {
  for (const statement of body) {
    if (logsOnly(statement)) continue;
    if (Node.isThrowStatement(statement)) return safeThrow(statement);
    if (Node.isReturnStatement(statement)) {
      const result = statement.getExpression();
      return !result || Boolean(responseStatus(result)) || formatsError(result, 2);
    }
    if (!Node.isIfStatement(statement) || !formatsError(statement.getExpression(), 0)) return false;
    if (!leavesHandler(blockStatements(statement.getThenStatement()))) return false;
    const other = statement.getElseStatement();
    if (other) return leavesHandler(blockStatements(other));
  }
  return false;
}

function formatsError(root: Node, hops: number): boolean {
  // A returning catch can still do the real work, including inside a return value.
  // Follow small formatter functions, allowing local string construction and reads.
  return [root, ...root.getDescendants()].every((node) => {
    if (Node.isCallExpression(node)) {
      const callee = node.getExpression();
      if (globalName(callee, 'encodeURIComponent') || globalName(callee, 'Error')) return true;
      if (Node.isPropertyAccessExpression(callee) && /^(trim|replace|startsWith|includes)$/.test(callee.getName())) {
        if (stringValue(callee.getExpression(), 3)) return true;
      }
      const fn = hops > 0 ? projectFunction(callee) : null;
      const body = fn && statements(fn);
      return Boolean(body?.length && body.length <= 8 && body.every((statement) => formatsError(statement, hops - 1)));
    }
    if (Node.isNewExpression(node) || Node.isAwaitExpression(node) ||
        Node.isPostfixUnaryExpression(node) || Node.isDeleteExpression(node)) return false;
    if (Node.isPrefixUnaryExpression(node)) {
      return node.getOperatorToken() !== SyntaxKind.PlusPlusToken &&
        node.getOperatorToken() !== SyntaxKind.MinusMinusToken;
    }
    if (!Node.isBinaryExpression(node)) return true;
    const op = node.getOperatorToken().getKind();
    if (op < SyntaxKind.FirstAssignment || op > SyntaxKind.LastAssignment) return true;
    const target = node.getLeft();
    if (!Node.isIdentifier(target)) return false;
    const block = root.getFirstAncestorByKind(SyntaxKind.Block);
    return target.getSymbol()?.getDeclarations().some((decl) =>
      Node.isVariableDeclaration(decl) && decl.getVariableStatement()?.getParent() === block) === true;
  });
}

function stringValue(node: Node, hops: number): boolean {
  if (node.getType().isString() || literalString(node) !== null || Node.isTemplateExpression(node)) return true;
  if (Node.isPropertyAccessExpression(node) && /^[A-Z_][A-Z0-9_]*$/.test(node.getName())) {
    const env = node.getExpression();
    if (Node.isPropertyAccessExpression(env) && env.getName() === 'env' && globalName(env.getExpression(), 'process')) {
      return true;
    }
  }
  if (hops <= 0) return false;
  if (Node.isIdentifier(node)) {
    const decl = node.getSymbol()?.getDeclarations()[0];
    if (!decl || !Node.isVariableDeclaration(decl) ||
        decl.getVariableStatement()?.getDeclarationKind() !== VariableDeclarationKind.Const) return false;
    const init = decl.getInitializer();
    return Boolean(init && stringValue(init, hops - 1));
  }
  if (Node.isBinaryExpression(node) && node.getOperatorToken().getKind() === SyntaxKind.BarBarToken) {
    return stringValue(node.getLeft(), hops - 1) && stringValue(node.getRight(), hops - 1);
  }
  if (!Node.isCallExpression(node)) return false;
  const callee = node.getExpression();
  return Node.isPropertyAccessExpression(callee) && /^(trim|replace)$/.test(callee.getName()) &&
    stringValue(callee.getExpression(), hops - 1);
}

function refusalIn(fn: Node, hops: number, helper = false): IdentityRefusal | undefined {
  const outer = statements(fn);
  if (!outer?.length) return undefined;
  let body = outer;
  const first = outer[0];
  if (!helper && Node.isTryStatement(first)) {
    const caught = first.getCatchClause();
    if (first.getFinallyBlock() || !caught || !leavesHandler(caught.getBlock().getStatements())) return undefined;
    body = first.getTryBlock().getStatements();
  }
  const bindings: Bindings = new Map();
  let unverified: IdentityRefusal | undefined;
  for (const statement of body.slice(0, 8)) {
    if (Node.isExpressionStatement(statement) && literalString(statement.getExpression()) === 'use server') continue;
    const stopped = hops > 0 ? calledRefusal(statement, hops - 1) : undefined;
    // The helper might do application work after its session-based refusal.
    if (stopped) return stopped;
    if (readSetup(statement, bindings, 2)) continue;
    if (!Node.isIfStatement(statement)) break;
    const identity = missingIdentity(statement.getExpression(), bindings);
    if (!identity) break;
    const branch = statement.getThenStatement();
    const result = refusal(branch);
    // Returning an HTTP response from a helper would only return to the caller.
    const stopsCaller = result && !(helper && result.how.startsWith('answers '));
    if (identity === true) return stopsCaller ? result : unverified;
    const end = result?.node ?? blockStatements(branch).at(-1);
    if (end && (Node.isThrowStatement(end) || Node.isReturnStatement(end) || Node.isExpressionStatement(end))) {
      unverified ??= { node: end, how: result?.how ?? 'refuses', session: identity };
    }
    if (!stopsCaller || statement.getElseStatement()) break;
  }
  return unverified;
}

function calledRefusal(statement: Node, hops: number): IdentityRefusal | undefined {
  let expression: Node | undefined;
  if (Node.isExpressionStatement(statement)) expression = statement.getExpression();
  if (Node.isVariableStatement(statement) && statement.getDeclarations().length === 1) {
    expression = statement.getDeclarations()[0].getInitializer();
  }
  if (!expression) return undefined;
  while (Node.isParenthesizedExpression(expression)) expression = expression.getExpression();
  if (!Node.isAwaitExpression(expression)) return undefined;
  const call = unwrap(expression);
  if (!Node.isCallExpression(call) || call.hasQuestionDotToken()) return undefined;
  const fn = identityHelper(call.getExpression());
  if (!fn || (!Node.isFunctionDeclaration(fn) && !Node.isFunctionExpression(fn) && !Node.isArrowFunction(fn)) ||
      call.getArguments().length > fn.getParameters().length ||
      !call.getArguments().every((arg) => literalString(arg) !== null) ||
      fn.getParameters().some((param) => !Node.isIdentifier(param.getNameNode()) || param.getInitializer())) return undefined;
  return refusalIn(fn, hops, true);
}

/**
 * Finds actions that only send the caller to a page. The destination must be
 * literal or a plain argument, with no lookup, formatting call or other work.
 */
export function redirectOnlyAction(fn: Node): Node | undefined {
  if (!Node.isFunctionDeclaration(fn) && !Node.isArrowFunction(fn) && !Node.isFunctionExpression(fn)) return undefined;
  const parameters = fn.getParameters();
  if (parameters.some((param) => param.getInitializer() || !Node.isIdentifier(param.getNameNode()))) return undefined;
  const body = statements(fn)?.filter((step) =>
    !Node.isExpressionStatement(step) || literalString(step.getExpression()) !== 'use server');
  if (body?.length !== 1) return undefined;
  const [step] = body;
  const expr = Node.isReturnStatement(step) || Node.isExpressionStatement(step) ? step.getExpression() : step;
  if (!expr || !Node.isCallExpression(expr) || !imported(expr.getExpression(), 'next/navigation', 'redirect')) return undefined;
  const [target] = expr.getArguments();
  if (!target || expr.getArguments().length !== 1) return undefined;
  if (literalString(target) !== null || parameters.some((param) => declarationOf(target) === param)) return step;
  return undefined;
}

/**
 * Reads the early refusal of a Next.js page, route or action, including in awaited
 * helpers. A Supabase cookie session is recorded as a read, with the line that uses it
 * to refuse callers, so a generic refusal reader cannot give that line credit.
 */
export function nextIdentityRefusal(decl: Node, ctx: DetectorContext): GuardInfo | null {
  const fn = Node.isVariableDeclaration(decl) ? handlerFunction(decl.getInitializer())
    : Node.isExportAssignment(decl) ? handlerFunction(decl.getExpression()) : decl;
  const stopped = fn && refusalIn(fn, 2);
  if (!stopped) return null;
  if (stopped.session) {
    return {
      name: 'auth.getSession',
      how: 'call',
      provider: 'Supabase',
      confidence: 'certain',
      basis: 'session-read',
      path: relPosix(ctx.project.root, stopped.session.getSourceFile().getFilePath()),
      line: stopped.session.getStartLineNumber(),
      refusal: {
        path: relPosix(ctx.project.root, stopped.node.getSourceFile().getFilePath()),
        line: stopped.node.getStartLineNumber(),
        nodeId: null,
      },
    };
  }
  return stopGuard({
    name: 'the handler itself',
    direct: true,
    callLine: null,
    stop: {
      file: stopped.node.getSourceFile().getFilePath(),
      line: stopped.node.getStartLineNumber(),
      how: stopped.how,
      snippet: stopped.node.getText(),
    },
  }, ctx);
}
