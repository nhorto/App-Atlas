/**
 * @fileoverview Finds Next.js App Router files that serve crawler instructions,
 * sitemaps and social images even though they have no GET export.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { ProjectInfo } from '../project.js';
import { applyGitignore } from '../project.js';
import type { CodeSite, GuardInfo } from '../../model/types.js';
import type { EndpointFinding } from './types.js';
import { buildIgnoreMatcher } from '../ignores.js';

const CODE_ROUTES = new Map([
  ['robots', '/robots.txt'],
  ['sitemap', '/sitemap.xml'],
  ['opengraph-image', '/opengraph-image'],
  ['twitter-image', '/twitter-image'],
]);
const STATIC_ROUTES = ['favicon.ico', 'robots.txt', 'sitemap.xml'];

/** The canonical address of one of the App Router's root metadata modules. */
export function nextMetadataAddress(file: string): string | undefined {
  const name = /^([^/]+)\.[jt]sx?$/.exec(file)?.[1];
  return name ? CODE_ROUTES.get(name) : undefined;
}

/** Records a metadata route with its own source receipt and any guard read from its handler. */
export function nextMetadataDoor(
  route: string,
  site: CodeSite,
  guards: GuardInfo[],
  kind: 'static' | 'function',
  handlerId = site.nodeId,
): EndpointFinding {
  return {
    type: 'endpoint',
    endpointKind: 'http-route',
    key: `GET ${route}`,
    name: `GET ${route}`,
    method: 'GET',
    route,
    framework: 'Next.js',
    writes: false,
    guards,
    site,
    handlerId,
    nextMetadata: kind,
  };
}

/** Finds static root metadata alongside the code files. These assets have no parser to report them. */
export function nextStaticMetadata(project: ProjectInfo): EndpointFinding[] {
  const dir = project.signals.nextAppDir;
  if (!dir) return [];
  const ignores = buildIgnoreMatcher(project.root, project.ignored);
  const candidates = applyGitignore(project.root, STATIC_ROUTES.map((name) => `${dir}/${name}`));
  return candidates.flatMap((relPath) => {
    const file = path.join(project.root, relPath);
    if (ignores.ignores(file)) return [];
    try {
      if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return [];
    } catch {
      return [];
    }
    return [nextMetadataDoor(`/${path.basename(relPath)}`, { path: relPath, line: 1, nodeId: null }, [], 'static')];
  });
}
