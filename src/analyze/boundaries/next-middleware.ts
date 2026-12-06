/**
 * @fileoverview Reads which Next.js requests pass through middleware. An excluded
 * path or a request condition must never be turned into a check on the whole route.
 */
import { Node } from 'ts-morph';
import type { SourceFile } from 'ts-morph';
import { literalString } from './ast.js';

/** Paths the middleware always sees and paths that depend on the incoming request. */
export function nextMatcherConfig(sf: SourceFile): { paths: string[]; conditional: string[] } {
  const config = sf.getVariableDeclaration('config');
  if (!config?.getVariableStatement()?.isExported()) {
    return sf.getExportedDeclarations().has('config')
      ? { paths: [], conditional: ['/:path*'] }
      : { paths: ['/:path*'], conditional: [] };
  }
  let init = config.getInitializer();
  while (init && (Node.isAsExpression(init) || Node.isSatisfiesExpression(init))) init = init.getExpression();
  if (!init || !Node.isObjectLiteralExpression(init) || init.getProperties().some(Node.isSpreadAssignment)) {
    return { paths: [], conditional: ['/:path*'] };
  }
  const matcher = init.getProperty('matcher');
  if (!matcher) return { paths: ['/:path*'], conditional: [] };
  const value = Node.isPropertyAssignment(matcher) ? matcher.getInitializer() : undefined;
  if (!value) return { paths: [], conditional: ['/:path*'] };
  const paths: string[] = [];
  const conditional: string[] = [];
  for (const item of Node.isArrayLiteralExpression(value) ? value.getElements() : [value]) {
    const pattern = literalString(item);
    if (pattern) {
      paths.push(pattern);
      continue;
    }
    const prop = Node.isObjectLiteralExpression(item) ? item.getProperty('source') : undefined;
    const source = prop && Node.isPropertyAssignment(prop) ? literalString(prop.getInitializer()) : null;
    if (Node.isObjectLiteralExpression(item) && item.getProperties().length === 1 && source) paths.push(source);
    else conditional.push(source ?? '/:path*');
  }
  return { paths, conditional };
}

type Coverage = 'all' | 'some' | 'none';
const SIMPLE = /^(?:\/(?:[\w.%~-]+|:\w+[+*?]?))*\/?$/;
const PARAM = /^:\w+$/;
const TAIL = /^:\w+([*+?])$/;

/** Whether every, some or none of a Next.js route's concrete URLs match a pattern. */
export function nextMatcherCoverage(matcher: string, route: string | null): Coverage {
  if (matcher === '/:path*' || matcher === '/(.*)') return 'all';
  if (!route) return 'some';
  const actual = route.split('/').filter(Boolean);
  const variable = actual.some((part) => part === '*' || part.startsWith(':') || part.includes('['));
  if (matcher.startsWith('/((?!') && matcher.endsWith(').*)')) {
    if (variable) return 'some';
    try {
      return new RegExp(`^${matcher}$`).test(route) ? 'all' : 'none';
    } catch {
      return 'some';
    }
  }
  if (!SIMPLE.test(matcher)) return 'some';
  const pattern = matcher.split('/').filter(Boolean);
  let cover: Coverage = 'all';
  for (const [index, part] of pattern.entries()) {
    const tail = index === pattern.length - 1 && TAIL.exec(part)?.[1];
    const segment = actual[index];
    if (!tail && TAIL.test(part)) return 'some';
    if (tail === '*') return cover;
    if (tail === '+' || tail === '?') {
      if (segment === '*' || segment?.includes('[')) return 'some';
      return tail === '+' ? (segment ? cover : 'none') : (actual.length <= index + 1 ? cover : 'none');
    }
    if (!segment) return 'none';
    if (segment === '*' || segment.includes('[')) return 'some';
    if (PARAM.test(part) || part === segment) continue;
    if (!PARAM.test(segment)) return 'none';
    cover = 'some';
  }
  return actual.length === pattern.length ? cover : 'none';
}
