/**
 * @fileoverview Blanks out the written text (quoted strings and template text) on the code
 * lines that touch a key sent to the browser, so a receipt or the live code viewer can show
 * how the key travels without ever showing a value written beside it — a fallback such as
 * `env.PARTNER_SECRET ?? '…'`, text glued onto the key, or a key-shaped string on the same
 * line. Text that is plainly not secret (a short word, a sentence, a path, a web address
 * without a password in it) stays readable.
 */
import { ts } from 'ts-morph';

/** What replaces hidden text inside its quotes: `'•••'`. */
export const MASKED_TEXT = '•••';

/** A name that sounds like something a credential is kept in. */
const CREDENTIAL_NAME = /(?:key|secret|token|credential|password|passwd|signature|salt|pepper)/i;

/**
 * Whether a piece of written text is plainly not a secret: empty, a few ordinary words, a
 * sentence, a route or file path, or a web address with no password or query in it. Every
 * word must be letters only (at most 24), a number of at most four digits, or a short
 * word ending in a few digits (`v2`, `sha256`). Anything that mixes letters and digits the
 * way generated keys do, or is too long to be a word, is not plain.
 */
export function plainlyNotSecret(text: string): boolean {
  if (!text.trim()) return true;
  if (text.length > 200) return false;
  const url = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(text);
  if (url && (url[1].includes('@') || /[?#]/.test(text))) return false;
  return text.split(/[^\p{L}\p{N}]+/u).filter(Boolean).every((word) =>
    /^\p{L}{1,24}$/u.test(word) || /^\p{N}{1,4}$/u.test(word) || (/^\p{L}+\p{N}{1,3}$/u.test(word) && word.length <= 6));
}

/** Text written in the code, with the part of the file between its quotes. */
interface Written {
  node: ts.Node;
  /** Where the text between the quotes (or `}` and `${`) starts and ends in the file. */
  start: number;
  end: number;
  text: string;
}

function written(node: ts.Node, source: ts.SourceFile): Written | undefined {
  const start = node.getStart(source);
  const end = node.getEnd();
  const inner = (open: number, close: number): Written => ({ node, start: start + open, end: end - close, text: source.text.slice(start + open, end - close) });
  switch (node.kind) {
    case ts.SyntaxKind.StringLiteral:
    case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
      return inner(1, 1);
    case ts.SyntaxKind.TemplateHead:
      return inner(1, 2);
    case ts.SyntaxKind.TemplateMiddle:
      return inner(1, 2);
    case ts.SyntaxKind.TemplateTail:
      return inner(1, 1);
    case ts.SyntaxKind.JsxText:
      return (node as ts.JsxText).containsOnlyTriviaWhiteSpaces ? undefined : inner(0, 0);
    default:
      return undefined;
  }
}

/**
 * Text that is part of how the code is put together rather than a value: an import path,
 * a type written as a string, a `'use server'` line.
 */
function structural(node: ts.Node): boolean {
  const parent = node.parent;
  if (!parent) return true;
  if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent) || ts.isExternalModuleReference(parent)) return true;
  if (ts.isLiteralTypeNode(parent)) return true;
  return ts.isExpressionStatement(parent) && (ts.isSourceFile(parent.parent) || ts.isBlock(parent.parent)) && ts.isStringLiteral(node);
}

/** The whole string or template a piece of template text belongs to. */
function wholeValue(node: ts.Node): ts.Node {
  if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
    let current: ts.Node = node.parent;
    if (ts.isTemplateSpan(current)) current = current.parent;
    return current;
  }
  return node;
}

/**
 * Whether text sits where a secret would: the other side of a `??` or `||` (a fallback),
 * either branch of `? :`, a default value, or the value of something named like a key
 * (`apiKey: '…'`, `const secret = '…'`). Such text is hidden even when it is a plain word,
 * since a word can be the password.
 */
function secretPosition(node: ts.Node): boolean {
  let value = wholeValue(node);
  while (value.parent && (ts.isParenthesizedExpression(value.parent) || ts.isAsExpression(value.parent) ||
      ts.isSatisfiesExpression(value.parent) || ts.isTypeAssertionExpression(value.parent))) value = value.parent;
  const parent = value.parent;
  if (!parent) return false;
  if (ts.isBinaryExpression(parent)) {
    const op = parent.operatorToken.kind;
    return op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken ||
      op === ts.SyntaxKind.QuestionQuestionEqualsToken || op === ts.SyntaxKind.BarBarEqualsToken ||
      (op === ts.SyntaxKind.EqualsToken && CREDENTIAL_NAME.test(parent.left.getText()));
  }
  if (ts.isConditionalExpression(parent)) return parent.condition !== value;
  if ((ts.isParameter(parent) || ts.isBindingElement(parent)) && parent.initializer === value) return true;
  if ((ts.isPropertyAssignment(parent) || ts.isVariableDeclaration(parent) || ts.isPropertyDeclaration(parent) ||
      ts.isJsxAttribute(parent)) && parent.name && CREDENTIAL_NAME.test(parent.name.getText())) return true;
  if (ts.isJsxExpression(parent) && parent.parent && ts.isJsxAttribute(parent.parent) && CREDENTIAL_NAME.test(parent.parent.name.getText())) return true;
  return false;
}

/**
 * Whether a template, read whole with each `${…}` standing in for a word, is plainly not
 * secret too. Each piece can look harmless while the whole is an address with a password
 * in it: `https://user:${key}@host/…`. Text that is not template text passes.
 */
function plainTemplate(node: ts.Node): boolean {
  const whole = wholeValue(node);
  if (!ts.isTemplateExpression(whole)) return true;
  const text = [whole.head.text, ...whole.templateSpans.map((span) => span.literal.text)].join('x');
  return plainlyNotSecret(text);
}

/**
 * The stretch of code a piece of text belongs to: its whole statement (or, inside a
 * one-line arrow function, its whole body). Text on a later line of the same statement
 * still counts as next to the key: `env.SECRET ??\n  '…'`.
 */
function statementOf(node: ts.Node): ts.Node {
  let current = node;
  while (current.parent && !ts.isSourceFile(current.parent) && !ts.isBlock(current.parent) && !ts.isModuleBlock(current.parent) &&
      !ts.isCaseClause(current.parent) && !ts.isDefaultClause(current.parent) &&
      !(ts.isArrowFunction(current.parent) && current.parent.body === current)) {
    current = current.parent;
  }
  return current;
}

function lineOf(source: ts.SourceFile, position: number): number {
  return source.getLineAndCharacterOfPosition(position).line + 1;
}

/**
 * Returns the file's text with written text hidden near a credential, line for line (a
 * hidden multi-line template keeps its line breaks, so line numbers still match). `lines`
 * are the 1-based lines that touch the credential: where it is read, where it is sent,
 * the door. On those lines' statements:
 *
 * - text in a secret's place (a fallback, a default, a key-named value) is always hidden;
 * - other text is hidden unless it is plainly not secret (see `plainlyNotSecret`);
 * - a fallback named instead of written (`env.SECRET || DEV_SECRET`) hides the text the
 *   name is set to elsewhere in the file.
 *
 * Runs when a receipt is saved (on every line of a credential's trace) and again whenever
 * the live code viewer opens a file one of those traces passes through.
 */
export function maskNearCredential(source: ts.SourceFile, lines: ReadonlySet<number>): string {
  if (!lines.size) return source.text;
  const pieces: Written[] = [];
  const visit = (node: ts.Node): void => {
    const piece = written(node, source);
    if (piece) pieces.push(piece);
    ts.forEachChild(node, visit);
  };
  visit(source);

  const touches = (node: ts.Node) => {
    const statement = statementOf(node);
    const from = lineOf(source, statement.getStart(source));
    const to = lineOf(source, statement.getEnd());
    for (const line of lines) if (line >= from && line <= to) return true;
    return false;
  };
  const hide: Written[] = [];
  const fallbackNames = new Set<string>();
  for (const piece of pieces) {
    if (structural(piece.node) || !piece.text || !touches(piece.node)) continue;
    if (secretPosition(piece.node) || !plainlyNotSecret(piece.text) || !plainTemplate(piece.node)) hide.push(piece);
  }
  // Fallbacks kept in a constant: `env.SECRET || DEV_SECRET`.
  const findNames = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind)) {
      for (const side of [node.left, node.right]) if (ts.isIdentifier(side) && touches(side)) fallbackNames.add(side.text);
    }
    ts.forEachChild(node, findNames);
  };
  findNames(source);
  if (fallbackNames.size) {
    for (const piece of pieces) {
      if (!piece.text) continue;
      let holder: ts.Node = wholeValue(piece.node);
      while (holder.parent && (ts.isParenthesizedExpression(holder.parent) || ts.isAsExpression(holder.parent))) holder = holder.parent;
      const declaration = holder.parent;
      if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer === holder &&
          ts.isIdentifier(declaration.name) && fallbackNames.has(declaration.name.text)) hide.push(piece);
    }
  }
  if (!hide.length) return source.text;

  let out = '';
  let at = 0;
  for (const piece of [...new Set(hide)].sort((a, b) => a.start - b.start)) {
    if (piece.start < at) continue;
    const breaks = piece.text.match(/\n/g)?.length ?? 0;
    out += source.text.slice(at, piece.start) + MASKED_TEXT + '\n'.repeat(breaks);
    at = piece.end;
  }
  return out + source.text.slice(at);
}

/**
 * The same as `maskNearCredential`, for a file read from disk as text: parses it first.
 * Used by the live code viewer; a file that isn't JavaScript or TypeScript is returned
 * unchanged, since a key's trace only passes through those.
 */
export function maskTextNearCredential(file: string, text: string, lines: ReadonlySet<number>): string {
  if (!lines.size || !/\.[cm]?[jt]sx?$/i.test(file)) return text;
  return maskNearCredential(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true), lines);
}

/**
 * The lines in one file that a key sent to the browser passes through, gathered from the
 * analyzer's findings (the read, the send and the door of each trace).
 */
export function credentialTraceLines(
  findings: readonly { kind?: string; path: string; line: number; trace?: { path: string; line: number }[] }[] | undefined,
  file: string,
): Set<number> {
  const key = (value: string) => value.replace(/\\/g, '/').replace(/^\.\//, '');
  const wanted = key(file);
  const out = new Set<number>();
  for (const finding of findings ?? []) {
    if (finding.kind !== 'sent-to-browser') continue;
    if (key(finding.path) === wanted) out.add(finding.line);
    for (const site of finding.trace ?? []) if (key(site.path) === wanted) out.add(site.line);
  }
  return out;
}
