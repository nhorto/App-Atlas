/** @fileoverview Lists exact addresses when a Hono wildcard handler forwards only entries from a fixed table. */
import { Node, SyntaxKind } from 'ts-morph';
import { exactConstantString, objectProp } from './ast.js';
import { honoInitializer, unwrapHonoExpression } from './hono.js';

type Address = { method: string; path: string };

/**
 * Reads a wildcard handler that looks up the exact URL, tests the method, and passes
 * every miss to Hono's next handler before doing any work. The table alone cannot say
 * what each match does, so callers still need to follow the selected branch.
 */
export function honoDispatchAddresses(handler: Node | undefined): Address[] | undefined {
  if (!handler || !(Node.isArrowFunction(handler) || Node.isFunctionExpression(handler))) return;
  const [context, next] = handler.getParameters().map((param) => param.getName());
  const body = handler.getBody();
  if (!context || !next || !Node.isBlock(body)) return;
  const [lookup, fallsThrough, work] = body.getStatements();
  if (!lookup || !Node.isVariableStatement(lookup) || !fallsThrough || !Node.isIfStatement(fallsThrough) || !work) return;

  const declarations = lookup.getDeclarations();
  if (declarations.length !== 1) return;
  const [entry] = declarations;
  const find = entry.getInitializer();
  if (!find || !Node.isCallExpression(find)) return;
  const findMember = find.getExpression();
  if (!Node.isPropertyAccessExpression(findMember) || findMember.getName() !== 'find') return;
  const [predicate] = find.getArguments();
  if (!predicate || !Node.isArrowFunction(predicate)) return;
  const row = predicate.getParameters()[0]?.getName();
  const equality = unwrapHonoExpression(predicate.getBody());
  if (!row || !Node.isBinaryExpression(equality) || equality.getOperatorToken().getKind() !== SyntaxKind.EqualsEqualsEqualsToken) return;
  const lookupField = propertyOf(equality.getLeft(), row);
  if (!lookupField || !requestField(equality.getRight(), context, 'path')) return;

  const condition = unwrapHonoExpression(fallsThrough.getExpression());
  if (!Node.isBinaryExpression(condition) || condition.getOperatorToken().getKind() !== SyntaxKind.BarBarToken) return;
  const noMatch = negated(condition.getLeft());
  const wrongMethod = negated(condition.getRight());
  if (!noMatch || !Node.isIdentifier(noMatch) || noMatch.getText() !== entry.getName()) return;
  if (!wrongMethod || !Node.isCallExpression(wrongMethod)) return;
  const includes = wrongMethod.getExpression();
  if (!Node.isPropertyAccessExpression(includes) || includes.getName() !== 'includes') return;
  const methodsField = propertyOf(includes.getExpression(), entry.getName());
  const [method] = wrongMethod.getArguments();
  if (!methodsField || !method || !requestField(method, context, 'method')) return;

  const branch = fallsThrough.getThenStatement();
  const exits = Node.isBlock(branch) ? branch.getStatements() : [branch];
  const exit = exits.length === 1 && Node.isReturnStatement(exits[0]) ? exits[0].getExpression() : undefined;
  if (!exit || !Node.isCallExpression(exit) || exit.getArguments().length ||
    exit.getExpression().getText() !== next || fallsThrough.getElseStatement()) return;

  const receiver = findMember.getExpression();
  const table = unwrapHonoExpression(honoInitializer(receiver) ?? receiver);
  if (!Node.isArrayLiteralExpression(table)) return;
  const addresses: Address[] = [];
  const seen = new Set<string>();
  for (const item of table.getElements()) {
    if (!Node.isObjectLiteralExpression(item) || item.getProperties().some(Node.isSpreadAssignment)) return;
    const path = exactConstantString(objectProp(item, lookupField));
    const list = objectProp(item, methodsField);
    if (!path || !/^\/[^:*?{}]*$/.test(path) || !list || !Node.isArrayLiteralExpression(list)) return;
    if (seen.has(path)) continue; // .find() returns the first matching row.
    seen.add(path);
    for (const value of list.getElements()) {
      const method = exactConstantString(value);
      if (!method || !/^[A-Z]+$/.test(method)) return;
      addresses.push({ method, path });
    }
  }
  return addresses;
}

function negated(expression: Node): Node | undefined {
  const node = unwrapHonoExpression(expression);
  return Node.isPrefixUnaryExpression(node) && node.getOperatorToken() === SyntaxKind.ExclamationToken
    ? unwrapHonoExpression(node.getOperand()) : undefined;
}

function propertyOf(expression: Node, receiver: string): string | undefined {
  const node = unwrapHonoExpression(expression);
  if (Node.isPropertyAccessExpression(node) && node.getExpression().getText() === receiver) return node.getName();
}

function requestField(expression: Node, context: string, field: string): boolean {
  const node = unwrapHonoExpression(expression);
  return Node.isPropertyAccessExpression(node) && node.getName() === field &&
    propertyOf(node.getExpression(), context) === 'req';
}
