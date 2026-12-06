/**
 * @fileoverview Finds where a Next.js handler refuses a missing sign-in. It reads
 * identity lookups and checks that error or redirect formatting does no other work.
 */
import { Node, SyntaxKind, VariableDeclarationKind } from 'ts-morph';
import type { ThrowStatement } from 'ts-morph';
import type { GuardInfo } from '../../model/types.js';
import { literalString } from './ast.js';
import { handlerFunction, projectFunction, stopGuard } from './stops.js';
import type { DetectorContext } from './types.js';

type Value = 'supabase' | 'supabase-user-result' | 'supabase-session-result'
  | 'user-result' | 'session-result' | 'identity' | 'auth-context' | 'user-id';
type Bindings = Map<string, Value>;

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

function statements(fn: Node): Node[] | null {
  if (!Node.isFunctionDeclaration(fn) && !Node.isFunctionExpression(fn) &&
      !Node.isArrowFunction(fn) && !Node.isMethodDeclaration(fn)) return null;
  const body = fn.getBody();
  if (!body) return null;
  return Node.isBlock(body) ? body.getStatements() : [body];
}

function member(value: Value | undefined, name: string): Value | undefined {
  if (name === 'data' && value === 'supabase-user-result') return 'user-result';
  if (name === 'data' && value === 'supabase-session-result') return 'session-result';
  if ((name === 'user' && value === 'user-result') || (name === 'session' && value === 'session-result')) return 'identity';
  if (name === 'user' && value === 'identity') return 'identity';
  if ((name === 'id' && value === 'identity') || (name === 'userId' && value === 'auth-context')) return 'user-id';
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
      if (callee.getName() === 'getSession') return 'supabase-session-result';
    }
  }
  if (node.getArguments().length) return undefined;
  if (resolved && imported(callee, '@clerk/nextjs/server', 'auth')) return 'auth-context';
  if (resolved && (imported(callee, '@clerk/nextjs/server', 'currentUser') ||
      imported(callee, 'next-auth', 'getServerSession') || authJsReader(callee))) return 'identity';
  if (hops <= 0) return undefined;
  const fn = projectFunction(callee);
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
    if (!value && !(call && Node.isCallExpression(call) && !call.getArguments().length &&
        imported(call.getExpression(), 'next/headers', 'cookies'))) return false;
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

function missingIdentity(condition: Node, bindings: Bindings): boolean {
  const expr = unwrap(condition);
  if (Node.isBinaryExpression(expr)) {
    const operator = expr.getOperatorToken().getKind();
    if (operator === SyntaxKind.BarBarToken) {
      // For a signed-out caller the left expression may itself throw. Require a
      // simple left term before relying on the right side to establish the refusal.
      return missingIdentity(expr.getLeft(), bindings) ||
        (Node.isIdentifier(unwrap(expr.getLeft())) && missingIdentity(expr.getRight(), bindings));
    }
    if (operator !== SyntaxKind.EqualsEqualsToken && operator !== SyntaxKind.EqualsEqualsEqualsToken) return false;
    const left = unwrap(expr.getLeft());
    const right = unwrap(expr.getRight());
    // A loose comparison to null accepts either representation of a missing user.
    if (operator === SyntaxKind.EqualsEqualsToken) {
      return (left.getKind() === SyntaxKind.NullKeyword && missingValue(expr.getRight(), bindings)) ||
        (right.getKind() === SyntaxKind.NullKeyword && missingValue(expr.getLeft(), bindings));
    }
    return false;
  }
  return Node.isPrefixUnaryExpression(expr) && expr.getOperatorToken() === SyntaxKind.ExclamationToken &&
    missingValue(expr.getOperand(), bindings);
}

function missingValue(expr: Node, bindings: Bindings): boolean {
  const value = valueOf(expr, bindings, 0);
  return value === 'identity' || value === 'user-id';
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

/**
 * Checks a Next.js entry for an early refusal reached with no user or session.
 * Follows the project's client factory and reader, and
 * only looks inside a leading try when the catch always leaves the handler.
 */
export function nextIdentityRefusal(decl: Node, ctx: DetectorContext): GuardInfo | null {
  const fn = Node.isVariableDeclaration(decl) ? handlerFunction(decl.getInitializer()) : decl;
  const outer = fn && statements(fn);
  if (!outer?.length) return null;
  let body = outer;
  const first = outer[0];
  if (Node.isTryStatement(first)) {
    const caught = first.getCatchClause();
    if (first.getFinallyBlock() || !caught || !leavesHandler(caught.getBlock().getStatements())) return null;
    body = first.getTryBlock().getStatements();
  }
  const bindings: Bindings = new Map();
  for (const statement of body.slice(0, 8)) {
    if (Node.isExpressionStatement(statement) && literalString(statement.getExpression()) === 'use server') continue;
    if (readSetup(statement, bindings, 2)) continue;
    if (!Node.isIfStatement(statement) || !missingIdentity(statement.getExpression(), bindings)) return null;
    const stopped = refusal(statement.getThenStatement());
    if (!stopped) return null;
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
  return null;
}
