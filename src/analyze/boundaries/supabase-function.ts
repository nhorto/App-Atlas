/** @fileoverview Follows an Edge Function from its request handler to caller refusals and sensitive effects. */
import path from 'node:path';
import { Node, SyntaxKind, type CallExpression, type Identifier } from 'ts-morph';
import { serviceForHost, serviceForPackage } from './catalog.js';
import type { DetectorContext } from './types.js';
import type { SupabaseEffect, SupabaseFunctionEvidence } from '../../model/supabase-functions.js';

type Check = NonNullable<SupabaseFunctionEvidence['check']>;
type Gate = Check | 'unclear' | null;

const USER_LOOKUP = /\.auth\.(getUser|getClaims)\s*$/;
const VERIFY_NAME = /^(?:getUser|getClaims|verify\w*|require\w*(?:Auth|User|Token|Session)\w*|assert\w*(?:Auth|User|Token)\w*|authenticate\w*|authorize\w*|checkAuth\w*|constructEvent\w*)$/i;
const STATUS = /^(401|403)$/;
const REQUEST_VALUE = /\b(?:req|request)\.(?:headers|json|url|text|method)\b|searchParams/;
const SERVER_SECRET = /\b(?:Deno|Bun)\.env\.get\(|\bprocess\.env\b/;
const IDENTITY_VALUE = /\b(?:user_?id|(?:user|customer|account)?email|owner_?id)\b/i;

function localDefinition(id: Node): Node | undefined {
  if (!Node.isIdentifier(id)) return undefined;
  try {
    return id.getDefinitions().map((definition) => definition.getDeclarationNode()).find(
      (node) => node && !node.getSourceFile().isDeclarationFile() && !Node.isImportSpecifier(node),
    );
  } catch {
    return undefined;
  }
}

function initializer(declaration: Node | undefined): Node | undefined {
  if (Node.isVariableDeclaration(declaration) || Node.isBindingElement(declaration)) {
    return declaration.getInitializer() ?? (Node.isBindingElement(declaration)
      ? initializer(declaration.getFirstAncestorByKind(SyntaxKind.VariableDeclaration)) : undefined);
  }
  return undefined;
}

function unwrap(node: Node | undefined): Node | undefined {
  while (Node.isAwaitExpression(node) || Node.isParenthesizedExpression(node) ||
      Node.isNonNullExpression(node) || Node.isAsExpression(node)) node = node.getExpression();
  return node;
}

function functionBody(expression: Node | undefined): Node | undefined {
  const definition = expression && (localDefinition(expression) ?? expression);
  const fn = unwrap(initializer(definition) ?? definition);
  return Node.isArrowFunction(fn) || Node.isFunctionExpression(fn) || Node.isFunctionDeclaration(fn)
    ? fn.getBody() : undefined;
}

/** Visits an expression's code in evaluation order, skipping callbacks that are only declared there. */
function callsIn(root: Node | undefined): CallExpression[] {
  const calls: CallExpression[] = [];
  function visit(node: Node): void {
    if (Node.isFunctionLikeDeclaration(node)) return;
    if (Node.isConditionalExpression(node)) {
      const choice = node.getCondition().getText();
      if (choice === 'true' || choice === 'false') {
        visit(choice === 'true' ? node.getWhenTrue() : node.getWhenFalse());
        return;
      }
    }
    if (Node.isBinaryExpression(node)) {
      const left = node.getLeft().getText();
      const operator = node.getOperatorToken().getText();
      if (left === 'false' && operator === '&&' || left === 'true' && operator === '||') return;
    }
    for (const child of node.forEachChildAsArray()) visit(child);
    if (Node.isCallExpression(node)) calls.push(node);
  }
  if (root) visit(root);
  return calls;
}

function supabaseClient(node: Node, depth = 0): boolean {
  if (depth > 3) return false;
  const definition = localDefinition(node);
  if (definition && (Node.isParameterDeclaration(definition) || Node.isVariableDeclaration(definition)) &&
      /\bSupabaseClient\b/.test(definition.getTypeNode()?.getText() ?? '')) return true;
  const creation = unwrap(initializer(definition) ?? node);
  if (!Node.isCallExpression(creation)) return /^supabase(?:Auth|Admin)?$/i.test(node.getText()) && !definition;
  const callee = creation.getExpression();
  const factory = callee.getText();
  if (/^create(?:Browser|Server)?Client$/.test(factory) && creation.getSourceFile().getImportDeclarations()
    .some((item) => /@supabase\/(?:supabase-js|ssr)\b/.test(item.getModuleSpecifierValue()) &&
      item.getNamedImports().some((named) => (named.getAliasNode() ?? named.getNameNode()).getText() === factory))) return true;
  const body = functionBody(callee);
  if (!Node.isBlock(body)) return !!body && supabaseClient(body, depth + 1);
  const returns = body.getStatements().filter(Node.isReturnStatement);
  return returns.length === 1 && !!returns[0].getExpression() && supabaseClient(returns[0].getExpression()!, depth + 1);
}

function serviceClient(node: Node, depth = 0): boolean {
  if (depth > 3) return false;
  const creation = unwrap(initializer(localDefinition(node)) ?? node);
  if (!Node.isCallExpression(creation)) return false;
  const factory = creation.getExpression().getText();
  if (/^create(?:Browser|Server)?Client$/.test(factory)) {
    const key = creation.getArguments()[1];
    return !!key && /(?:SUPABASE_SERVICE_ROLE_KEY|SUPABASE_SECRET_KEYS|SB_SERVICE_ROLE_KEY)/.test(suppliedText(key));
  }
  const body = functionBody(creation.getExpression());
  if (!Node.isBlock(body)) return !!body && serviceClient(body, depth + 1);
  const returns = body.getStatements().filter(Node.isReturnStatement);
  return returns.length === 1 && !!returns[0].getExpression() && serviceClient(returns[0].getExpression()!, depth + 1);
}

function lookup(node: Node | undefined, depth = 0): string | undefined {
  if (!node || depth > 3) return undefined;
  const expression = unwrap(node);
  if (!Node.isCallExpression(expression)) return undefined;
  const name = USER_LOOKUP.exec(expression.getExpression().getText())?.[1];
  const auth = expression.getExpression();
  const receiver = Node.isPropertyAccessExpression(auth) ? auth.getExpression() : undefined;
  if (name && Node.isPropertyAccessExpression(receiver) && supabaseClient(receiver.getExpression())) {
    return `Supabase auth.${name}()`;
  }
  const body = functionBody(expression.getExpression());
  if (!Node.isBlock(body)) return lookup(body, depth + 1);
  // Only accept helpers whose successful return is derived from Supabase's result.
  // Returning null on failure is fine. A fabricated fallback is never verified identity.
  const returned = body.getDescendantsOfKind(SyntaxKind.ReturnStatement).filter((ret) =>
    ret.getFirstAncestor(Node.isFunctionLikeDeclaration) === body.getParent());
  const values = returned.map((ret) => unwrap(ret.getExpression())).filter((value) =>
    value && value.getKind() !== SyntaxKind.NullKeyword && value.getText() !== 'undefined');
  if (values.length === 0) return undefined;
  const proven = values.map((value) => {
    if (Node.isIdentifier(value)) return lookup(initializer(localDefinition(value)), depth + 1);
    if (Node.isPropertyAccessExpression(value)) {
      return lookup(initializer(localDefinition(value.getExpression())), depth + 1);
    }
    return lookup(value, depth + 1);
  });
  return proven.every(Boolean) ? proven[0] : undefined;
}

function credentialTableLookup(node: Node | undefined): boolean {
  const text = node?.getText() ?? '';
  return /\.from\s*\(/.test(text) && /\.eq\(\s*['"](?:token|api_key|key_hash)['"]\s*,/.test(text)
    && /\.(?:maybeSingle|single)\(\s*\)/.test(text);
}

function responseStatus(response: Node | undefined): string | undefined {
  if (Node.isNewExpression(response) && response.getExpression().getText() === 'Response' ||
      Node.isCallExpression(response) && /(?:^|\.)json$/i.test(response.getExpression().getText())) {
    for (const arg of response.getArguments()) {
      if (Node.isNumericLiteral(arg) && /^(?:[2345]\d\d)$/.test(arg.getText())) return arg.getText();
      if (!Node.isObjectLiteralExpression(arg)) continue;
      const status = arg.getProperty('status');
      if (Node.isPropertyAssignment(status)) return status.getInitializer()?.getText();
    }
  }
  return undefined;
}

function rejection(statement: Node, allowBadSignature = false): Node | undefined {
  const steps = Node.isBlock(statement) ? statement.getStatements() : [statement];
  const last = steps.at(-1);
  if (!Node.isReturnStatement(last)) return undefined;
  const status = responseStatus(unwrap(last.getExpression())) ?? '';
  return STATUS.test(status) || allowBadSignature && status === '400' ? last : undefined;
}

function rootIdentifier(node: Node): Identifier | undefined {
  let first = unwrap(node);
  while (Node.isPropertyAccessExpression(first)) first = first.getExpression();
  return Node.isIdentifier(first) ? first : undefined;
}

function resultField(node: Node): string | undefined {
  if (Node.isPropertyAccessExpression(node)) return node.getName();
  const def = localDefinition(node);
  return Node.isBindingElement(def) ? (def.getPropertyNameNode() ?? def.getNameNode()).getText() : undefined;
}

function failureTerms(condition: Node): { value: Node; absent: boolean }[] {
  const expr = unwrap(condition)!;
  if (Node.isBinaryExpression(expr) && expr.getOperatorToken().getKind() === SyntaxKind.BarBarToken) {
    return [...failureTerms(expr.getLeft()), ...failureTerms(expr.getRight())];
  }
  if (Node.isPrefixUnaryExpression(expr) && expr.getOperatorToken() === SyntaxKind.ExclamationToken) {
    return [{ value: unwrap(expr.getOperand())!, absent: true }];
  }
  if (Node.isBinaryExpression(expr) && /^(?:==|===)$/.test(expr.getOperatorToken().getText())) {
    if (/^(?:null|undefined|false)$/.test(expr.getRight().getText())) return [{ value: expr.getLeft(), absent: true }];
    if (/^(?:null|undefined|false)$/.test(expr.getLeft().getText())) return [{ value: expr.getRight(), absent: true }];
  }
  return resultField(expr) === 'error' ? [{ value: expr, absent: false }] : [];
}

function verifiedFailure(condition: Node): string | undefined {
  for (const { value, absent } of failureTerms(condition)) {
    const id = rootIdentifier(value);
    const init = id && initializer(localDefinition(id));
    const name = lookup(init);
    const field = resultField(value);
    // The full Supabase response object is truthy even when verification failed.
    // Check the error field or the verified identity inside it.
    if (name && field === 'error' && !absent) return name;
    if (name && absent && field !== 'error') {
      const call = unwrap(init);
      const direct = Node.isCallExpression(call) && USER_LOOKUP.test(call.getExpression().getText());
      if (!direct || field === 'user' || name.includes('getClaims') && (field === 'claims' || field === 'data')) return name;
    }
    if (credentialTableLookup(init) && absent) return 'a lookup of the caller’s key';
  }
  return undefined;
}

function suppliedText(node: Node, depth = 0): string {
  if (depth > 2) return '';
  const ids = Node.isIdentifier(node) ? [node] : node.getDescendantsOfKind(SyntaxKind.Identifier);
  const input = ids.slice(0, 35).flatMap((id) => {
    const init = initializer(localDefinition(id));
    return init ? [suppliedText(init, depth + 1)] : [];
  });
  return [node.getText(), ...input].join(' ');
}

function harmlessRefusal(condition: Node): boolean {
  const local = condition.getText();
  const source = suppliedText(condition);
  if (/origin|cors/i.test(local) && /origin|cors/i.test(source)) return true;
  // An unverified identity stays under the caller's control, even when it is
  // used to look up a user's role. A successful auth lookup changes that.
  if (IDENTITY_VALUE.test(source) && /\.json\(|searchParams|\.query\b/.test(source) &&
      !/\.auth\.(?:getUser|getClaims)|jwtVerify|\.eq\(\s*['"](?:token|api_key)/.test(source)) return true;
  // Requiring a header just to be present does not verify its contents.
  if (/^\s*!\s*\w+\s*$/.test(local) && /\.headers\.get\(/.test(source) &&
      !/verify|\.eq\(|===|!==/.test(source)) return true;
  return false;
}

function textValue(node: Node | undefined, depth = 0): string | undefined {
  if (!node || depth > 3) return undefined;
  if (Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node)) return node.getLiteralText();
  if (Node.isTemplateExpression(node)) return node.getHead().getLiteralText();
  return textValue(initializer(localDefinition(node)), depth + 1);
}

function paidSdk(call: CallExpression): string | undefined {
  const callee = call.getExpression();
  if (!/\.(?:chat\.completions\.create|responses\.create|messages\.create|images\.generate|audio\.(?:speech|transcriptions)\.create|textToSpeech\.convert)$/.test(callee.getText())) {
    return undefined;
  }
  const client = rootIdentifier(callee);
  const factory = client && unwrap(initializer(localDefinition(client)));
  if (!Node.isNewExpression(factory)) return undefined;
  const factoryName = factory.getExpression().getText();
  for (const item of factory.getSourceFile().getImportDeclarations()) {
    if (item.getDefaultImport()?.getText() !== factoryName &&
        !item.getNamedImports().some((named) => (named.getAliasNode() ?? named.getNameNode()).getText() === factoryName)) continue;
    const pkg = item.getModuleSpecifierValue().replace(/^npm:|^https:\/\/esm\.sh\//, '').replace(/@[^@/]+$/, '');
    const service = serviceForPackage(pkg);
    if (service?.category === 'ai') return service.name;
  }
  return undefined;
}

/**
 * Whether a database call is pointed at a user the caller named: its chain filters on a
 * user column (`.eq('user_id', userId)`, `.eq('email', email)`) with a value taken from the
 * request's body or address. That is the shape where whoever sends the request picks whose
 * rows are changed — recorded on the effect so the report can say "for any user they name".
 */
function filtersOnSuppliedUser(call: CallExpression): boolean {
  const chain = call.getFirstAncestor((ancestor) => Node.isAwaitExpression(ancestor)) ?? call.getParent();
  if (!chain) return false;
  return chain.getDescendantsOfKind(SyntaxKind.CallExpression).some((item) => {
    if (!/\.(?:eq|match)$/.test(item.getExpression().getText())) return false;
    const [column, value] = item.getArguments();
    if (!column || !value || !/^['"](?:user_?id|owner_?id|user_email|email|id)['"]$/.test(column.getText())) return false;
    const source = suppliedText(value);
    return IDENTITY_VALUE.test(source) && /\.json\(|searchParams|\.query\b/.test(source);
  });
}

function effectOf(call: CallExpression, ctx: DetectorContext): (SupabaseEffect & { privileged?: boolean }) | undefined {
  const callee = call.getExpression();
  const text = callee.getText();
  if (text === 'fetch' || text === 'globalThis.fetch') {
    const url = textValue(call.getArguments()[0]);
    if (!url) return undefined;
    try {
      const service = serviceForHost(new URL(url).hostname);
      if (service?.category === 'ai') return { kind: 'paid', target: service.name, site: ctx.site(call, 'paid API call') };
    } catch {
      // This fetch may have a relative or computed address.
    }
  }
  const paid = paidSdk(call);
  if (paid) return { kind: 'paid', target: paid, site: ctx.site(call, 'paid API call') };
  if (!Node.isPropertyAccessExpression(callee)) return undefined;
  const verb = callee.getName();
  if (!/^(?:insert|upsert|update|delete|select)$/.test(verb)) return undefined;
  const from = callsIn(callee.getExpression()).find((item) => /\.from$/.test(item.getExpression().getText()));
  const fromMethod = from?.getExpression();
  if (!from || !Node.isPropertyAccessExpression(fromMethod) || !supabaseClient(fromMethod.getExpression())) return undefined;
  const privileged = serviceClient(fromMethod.getExpression());
  const target = textValue(from.getArguments()[0]) ?? 'the database';
  if (verb !== 'select') {
    return { kind: 'write', target, site: ctx.site(call, 'Supabase write'), privileged, ...(filtersOnSuppliedUser(call) ? { anyUserId: true } : {}) };
  }
  // A select used to look up a role is not itself a disclosure. Only follow
  // rows scoped with a supplied identity when the selected result is returned.
  const binding = call.getFirstAncestorByKind(SyntaxKind.VariableDeclaration)?.getNameNode();
  const block = call.getFirstAncestorByKind(SyntaxKind.Block);
  if (!binding || !block) return undefined;
  const chain = call.getFirstAncestor((ancestor) => Node.isAwaitExpression(ancestor))?.getText() ?? '';
  if (!/\.eq\(\s*['"](?:user_?id|owner_?id|user_email|email|id)['"]/.test(chain) ||
      !IDENTITY_VALUE.test(suppliedText(call.getParentIfKind(SyntaxKind.PropertyAccessExpression)?.getParent() ?? call))) return undefined;
  const selected = (Node.isObjectBindingPattern(binding) ? binding.getElements().filter((item) =>
    (item.getPropertyNameNode() ?? item.getNameNode()).getText() === 'data').map((item) => item.getName()) : [binding.getText()]);
  if (selected.some((name) => /^\w+$/.test(name) && block.getDescendantsOfKind(SyntaxKind.ReturnStatement).some((ret) =>
    /(?:Response|json)\(/.test(ret.getText()) && new RegExp(`\\b${name}\\b`).test(ret.getText())))) {
    // Only reads scoped by an identity the request supplied get here, so the caller chose whose rows these are.
    return { kind: 'read', target, site: ctx.site(call, 'Supabase read'), privileged, anyUserId: true };
  }
  return undefined;
}

function signatureCheck(call: CallExpression): string | undefined {
  const text = call.getExpression().getText();
  if (/\.webhooks\.constructEvent(?:Async)?$/.test(text) && call.getArguments().length >= 3 &&
      SERVER_SECRET.test(suppliedText(call.getArguments()[2]))) return 'webhook signature verification';
  if (text === 'jwtVerify' && call.getArguments()[1] &&
      SERVER_SECRET.test(suppliedText(call.getArguments()[1]))) {
    const imports = call.getSourceFile().getImportDeclarations();
    if (imports.some((item) => /(?:^|[/:])jose(?:[@/]|$)/.test(item.getModuleSpecifierValue()) &&
        item.getNamedImports().some((id) => id.getName() === 'jwtVerify'))) return 'JWT signature verification';
  }
  return undefined;
}

function comparesCallerSecret(condition: Node): boolean {
  const expr = unwrap(condition);
  if (!Node.isBinaryExpression(expr)) return false;
  const op = expr.getOperatorToken().getText();
  if (op === '&&' || op === '||') {
    return comparesCallerSecret(expr.getLeft()) || comparesCallerSecret(expr.getRight());
  }
  if (!/^(?:===|!==|==|!=)$/.test(op)) return false;
  const left = suppliedText(expr.getLeft());
  const right = suppliedText(expr.getRight());
  return SERVER_SECRET.test(left) && REQUEST_VALUE.test(right) ||
    SERVER_SECRET.test(right) && REQUEST_VALUE.test(left);
}

function harmlessReply(node: Node): boolean {
  if (!Node.isReturnStatement(node)) return false;
  const response = unwrap(node.getExpression());
  if (/^(?:204|[45]\d\d)$/.test(responseStatus(response) ?? '')) return true;
  if (!response) return true;
  if (Node.isNewExpression(response) && response.getExpression().getText() === 'Response' &&
      response.getArguments()[0]?.getKind() === SyntaxKind.NullKeyword) return true;
  if (/\bpreflight\s*\(/.test(initializer(localDefinition(response))?.getText() ?? response.getText())) return true;
  if (node.getFirstAncestorByKind(SyntaxKind.CatchClause) && Node.isCallExpression(response) &&
      /(?:^|\.)json$/.test(response.getExpression().getText()) && response.getArguments().length >= 2) {
    const payload = response.getArguments()[0];
    // An error-only response in a catch can use a status selected by its error helper.
    return Node.isObjectLiteralExpression(payload) && payload.getProperties().length === 1 && !!payload.getProperty('error');
  }
  return false;
}

/** Traces the deployed handler, including called helpers, and records refusals and effects without source text. */
export function readSupabaseFunction(handler: Node | undefined, ctx: DetectorContext): SupabaseFunctionEvidence {
  const body = functionBody(handler);
  if (!body) return { effects: [] };
  const open: SupabaseEffect[] = [];
  const observed: Gate[] = [];
  const checks: Check[] = [];
  const responseGates: Gate[] = [];
  const active = new Set<Node>();
  const site = (node: Node) => ({
    path: path.posix.normalize(path.posix.join(path.posix.dirname(ctx.ref.relPath),
      path.relative(path.dirname(ctx.ref.absPath), node.getSourceFile().getFilePath()).split(path.sep).join('/'))),
    line: node.getStartLineNumber(), nodeId: null,
  });

  function scanExpression(node: Node | undefined, initial: Gate, caught?: Node): Gate {
    let gate = initial;
    for (const call of callsIn(node)) {
      const callee = call.getExpression();
      const signature = signatureCheck(call);
      const refuse = caught && rejection(caught, signature === 'webhook signature verification');
      if (signature && refuse) {
        const check: Check = { name: signature, site: site(refuse),
          ...(signature === 'webhook signature verification' ? { signature: true } : {}) };
        checks.push(check);
        gate = check;
      }
      const effect = effectOf(call, ctx);
      if (effect) {
        observed.push(gate);
        if (!gate && effect.privileged !== false) {
          open.push({ kind: effect.kind, target: effect.target, site: site(call), ...(effect.anyUserId ? { anyUserId: true } : {}) });
        }
      }
      const helper = functionBody(callee);
      if (helper && active.size < 5 && !active.has(helper)) {
        active.add(helper);
        scan(helper, gate);
        active.delete(helper);
      } else if (!gate && VERIFY_NAME.test(callee.getText().split('.').at(-1) ?? '') && !USER_LOOKUP.test(callee.getText())) {
        gate = 'unclear';
      }
    }
    return gate;
  }

  function scan(node: Node, incoming: Gate, caught?: Node): Gate | undefined {
    if (Node.isBlock(node)) {
      let gate: Gate | undefined = incoming;
      for (const stmt of node.getStatements()) {
        if (gate === undefined) break;
        gate = scan(stmt, gate, caught);
      }
      return gate;
    }
    if (Node.isIfStatement(node)) {
      const condition = node.getExpression();
      const conditionText = condition.getText();
      const gate = scanExpression(condition, incoming, caught);
      if (conditionText === 'false') return node.getElseStatement() ? scan(node.getElseStatement()!, gate, caught) : gate;
      if (conditionText === 'true') return scan(node.getThenStatement(), gate, caught);
      const refused = rejection(node.getThenStatement());
      if (refused && !node.getElseStatement()) {
        const name = verifiedFailure(condition);
        if (name) {
          const check = { name, site: site(refused) };
          checks.push(check);
          return check;
        }
        return gate ?? (harmlessRefusal(condition) ? null : 'unclear');
      }
      const term = rootIdentifier(condition);
      const reliesOnUser = term && lookup(initializer(localDefinition(term)));
      const guardedFallback = verifiedFailure(condition);
      const testsCredential = comparesCallerSecret(condition);
      const thenGate = gate ?? (reliesOnUser || testsCredential ? 'unclear' : null);
      const otherGate = gate ?? (guardedFallback || testsCredential ? 'unclear' : null);
      const then = scan(node.getThenStatement(), thenGate, caught);
      const otherwise = node.getElseStatement() ? scan(node.getElseStatement()!, otherGate, caught) : otherGate;
      if (then === undefined) return otherwise;
      if (otherwise === undefined) return then;
      if (then === otherwise) return then;
      if (REQUEST_VALUE.test(suppliedText(condition)) && (then === null || otherwise === null)) return null;
      return incoming ?? 'unclear';
    }
    if (Node.isTryStatement(node)) {
      const onError = node.getCatchClause()?.getBlock();
      const result = scan(node.getTryBlock(), incoming, onError);
      const afterError = onError ? scan(onError, incoming, caught) : undefined;
      const continuation = afterError === undefined ? result : incoming ?? 'unclear';
      const final = node.getFinallyBlock();
      return final ? scan(final, continuation ?? incoming, caught) : continuation;
    }
    if (Node.isForStatement(node) || Node.isForOfStatement(node) || Node.isForInStatement(node) ||
        Node.isWhileStatement(node) || Node.isDoStatement(node)) {
      scan(node.getStatement(), incoming, caught);
      return incoming;
    }
    if (Node.isSwitchStatement(node)) {
      for (const clause of node.getClauses()) {
        let gate: Gate | undefined = incoming;
        for (const stmt of clause.getStatements()) {
          if (gate === undefined) break;
          gate = scan(stmt, gate, caught);
        }
      }
      return incoming;
    }
    if (Node.isReturnStatement(node) || Node.isThrowStatement(node)) {
      const response = node.getExpression();
      const gate = scanExpression(response, incoming, caught);
      // CORS preflight and error replies stand outside the protected operation.
      // An ordinary success reply on a different path prevents a checked verdict.
      if (active.size === 1 && Node.isReturnStatement(node) && !harmlessReply(node)) responseGates.push(gate);
      return undefined;
    }
    return scanExpression(node, incoming, caught);
  }

  active.add(body);
  scan(body, null);
  const check = observed.length
    ? observed.every((gate) => gate && gate !== 'unclear') ? observed[0] as Check : undefined
    : responseGates.every((gate) => gate && gate !== 'unclear') ? checks[0] : undefined;
  return { ...(check ? { check } : {}), effects: [...new Map(open.map((effect) => [effect.target, effect])).values()] };
}
