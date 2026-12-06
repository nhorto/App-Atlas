/** @fileoverview Assembles Hono addresses and finds which middleware runs before each mounted handler. */
import { makeEndpointId } from '../../model/types.js';
import { joinHonoPath } from './hono.js';
import type { HonoFactoryCall, HonoMount, HonoRegistration } from './hono.js';
import type { GuardInfo } from '../../model/types.js';
import type { BoundaryFinding, EndpointFinding, GuardFinding } from './types.js';

interface RouteStep {
  at: HonoRegistration;
  file: string;
  route: string;
  unplaced?: boolean;
}

type Coverage = 'none' | 'some' | 'all';
type Placement = HonoMount | HonoFactoryCall;

function pathCoverage(pattern: string, route: string): Coverage {
  if (pattern === '/*' || pattern === route) return 'all';
  if (pattern.includes('…') || route.includes('…')) return 'some';
  const fixed = (value: string) => value.split('/').slice(1).findIndex((segment) => /[:*?{}]/.test(segment));
  const wildcard = pattern.endsWith('/*');
  const prefix = wildcard ? pattern.slice(0, -2) : pattern;
  if (wildcard && fixed(prefix) === -1 && (route === prefix || route.startsWith(`${prefix}/`))) return 'all';
  if (fixed(prefix) === -1 && fixed(route) === -1) return 'none';
  const head = (value: string) => {
    const dynamic = fixed(value);
    return dynamic < 0 ? value : value.split('/').slice(0, dynamic + 1).join('/');
  };
  const a = head(prefix);
  const b = head(route);
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`) ? 'some' : 'none';
}

function middlewareCoverage(guard: GuardFinding, step: RouteStep, finalRoute: string): Coverage {
  const at = guard.hono!;
  const inOrder = guard.coversFrom?.path === step.file && at.scope === step.at.scope;
  if (inOrder && at.offset >= step.at.offset) return 'none';
  const match = pathCoverage(guard.matchers[0], step.route);
  if (match !== 'all') return match;
  if (guard.except?.some((entry) => pathCoverage(entry, finalRoute) === 'some')) return 'some';
  return inOrder && !at.conditional && !step.at.conditional ? 'all' : 'some';
}

const MAX_PLACEMENTS = 6;

function mountPaths(
  step: RouteStep,
  parents: Map<string, Placement[]>,
  steps: RouteStep[] = [],
): RouteStep[][] {
  if (steps.some((prior) => prior.at.router === step.at.router)) return [];
  const path = [...steps, step];
  const mounts = parents.get(step.at.router);
  if (!mounts) return [step.at.local ? [...steps, { ...step, unplaced: true }] : path];
  const placements: RouteStep[][] = [];
  for (const mount of mounts) {
    // Hono copies the routes already registered on the child when .route() runs.
    if (step.file === mount.path && step.at.scope === mount.at.scope && step.at.offset >= mount.at.offset) continue;
    const factory = mount.type === 'hono-factory-call' ? mount.template : undefined;
    const prefix = mount.type === 'hono-mount' ? mount.prefix : '';
    const route = prefix === null || step.route.startsWith('…')
      ? `…${step.route.replace(/^…/, '')}`
      : joinHonoPath(prefix, step.route);
    // A registration in a branch or another function may never run before the
    // factory hands its app back. Keep its address and checks undecided.
    const unplaced = step.unplaced || (factory &&
      (step.at.conditional || step.file !== factory.path || step.at.scope !== factory.scope));
    placements.push(...mountPaths({ at: mount.at, file: mount.path, route, unplaced }, parents, path));
    if (placements.length > MAX_PLACEMENTS) return placements;
  }
  return placements;
}

/**
 * Resolves each fresh factory app and each mounted copy separately. A factory starts
 * each app with the registrations in its body, and later registrations stay with the
 * app they were made on. A local app without a known caller or mount has an unreadable
 * address and gets no credit for a check.
 */
export function composeHonoRoutes(findings: BoundaryFinding[]): BoundaryFinding[] {
  const parents = new Map<string, Placement[]>();
  const middleware = new Map<string, GuardFinding[]>();
  const instances = new Map<string, HonoFactoryCall>();
  const inheritedFrom = new Map<GuardFinding, GuardFinding>();
  const doors: (EndpointFinding & { hono: HonoRegistration })[] = [];
  const rest: BoundaryFinding[] = [];
  for (const finding of findings) {
    if (finding.type === 'hono-mount' || finding.type === 'hono-factory-call') {
      const child = finding.type === 'hono-mount' ? finding.child : finding.template.router;
      if (finding.type === 'hono-factory-call') instances.set(finding.at.router, finding);
      const mounts = parents.get(child) ?? [];
      mounts.push(finding);
      parents.set(child, mounts);
    } else if (finding.type === 'guard' && finding.hono) {
      const guards = middleware.get(finding.hono.router) ?? [];
      guards.push(finding);
      middleware.set(finding.hono.router, guards);
    } else if (finding.type === 'endpoint' && finding.hono && finding.route !== null) {
      doors.push({ ...finding, hono: finding.hono });
    } else {
      rest.push(finding);
    }
  }

  const guardsFor = (router: string, depth = 0): GuardFinding[] => {
    const own = middleware.get(router) ?? [];
    const instance = instances.get(router);
    if (!instance || depth >= MAX_PLACEMENTS) return own;
    // Internal middleware also runs before handlers added after the factory returns.
    // Place it at the creation call so it cannot reach back into an earlier registration.
    const inherited = guardsFor(instance.template.router, depth + 1).map((guard) => {
      const conditional = instance.at.conditional || guard.hono!.conditional ||
        guard.coversFrom?.path !== instance.template.path || guard.hono!.scope !== instance.template.scope;
      const copy = {
        ...guard, hono: { ...instance.at, conditional },
        coversFrom: { path: instance.path, line: guard.coversFrom?.line ?? 1 },
      };
      inheritedFrom.set(copy, inheritedFrom.get(guard) ?? guard);
      return copy;
    });
    const guards = [...own, ...inherited];
    middleware.set(router, guards);
    instances.delete(router);
    return guards;
  };

  const copies = new Map<string, { original: EndpointFinding; placed: EndpointFinding }[]>();
  const byGuard = new Map<GuardFinding, Map<string, number>>();
  for (const door of doors) {
    const local = { at: door.hono, file: door.site.path, route: door.route! };
    const placements = mountPaths(local, parents);
    const tooMany = placements.length > MAX_PLACEMENTS;
    for (const steps of tooMany ? [[{ ...local, route: `…${local.route.replace(/^…/, '')}` }]] : placements) {
      const final = steps.at(-1)!;
      const placed = final.unplaced ? `…${final.route.replace(/^…/, '')}` : final.route;
      const unread = tooMany || placed.startsWith('…');
      const paths = !door.honoDispatch || unread ? [placed]
        : [...new Set(door.honoDispatch.filter((route) => pathCoverage(placed, route) === 'all'))];
      for (const route of paths) {
        const name = `${door.method} ${route}`;
        const key = unread ? `${name}\0${door.site.path}:${door.hono.offset}` : name;
        // The lookup establishes which addresses reach a branch, but the handler's
        // combined effects and checks would attribute every branch to every address.
        const finding = door.honoDispatch || final.unplaced ? {
          ...door, handlerId: null, handlerFacts: undefined, handlerUnlinked: true,
          guards: [], firstCalls: [],
        } : door;
        const id = makeEndpointId(door.endpointKind, key);
        const group = copies.get(id) ?? [];
        group.push({ original: door, placed: { ...finding, key, name, route } });
        copies.set(id, group);
        if (unread) continue;

        const covering = new Map<GuardFinding, boolean>();
        for (const step of steps) {
          for (const guard of guardsFor(step.at.router)) {
            const coverage = middlewareCoverage(guard, step, route);
            if (coverage === 'none') continue;
            const original = inheritedFrom.get(guard) ?? guard;
            covering.set(original, covering.get(original) === true || coverage === 'all');
          }
        }
        for (const [guard, covered] of covering) {
          const counts = byGuard.get(guard) ?? new Map();
          counts.set(id, (counts.get(id) ?? 0) + Number(covered));
          byGuard.set(guard, counts);
        }
      }
    }
  }

  for (const group of copies.values()) {
    const distinct = new Set(group.map(({ original }) => original));
    if (distinct.size === 1) {
      for (const { placed } of group) rest.push(placed);
      continue;
    }
    // Several different handlers claim the same address. The ordinary merge can pool
    // their receipts, but a check on only one handler says nothing about the other.
    const places = group.map(({ placed }) => placed);
    const commonChecks = places[0].guards.filter((guard) =>
      places.every((place) => place.guards.some((candidate) => sameCheck(guard, candidate))));
    for (const place of places) {
      rest.push({ ...place, guards: commonChecks, firstCalls: [], handlerUnlinked: true });
    }
  }

  for (const [guard, counts] of byGuard) {
    const certain = new Set<string>();
    const uncertain = new Set<string>();
    for (const [id, count] of counts) {
      (count === copies.get(id)?.length ? certain : uncertain).add(id);
    }
    if (certain.size) rest.push({ ...guard, honoDoors: certain });
    if (uncertain.size) rest.push({ ...guard, honoDoors: uncertain, exceptUnread: true });
  }
  return rest;
}

function sameCheck(left: GuardInfo, right: GuardInfo): boolean {
  return left.name === right.name && left.basis === right.basis && left.path === right.path && left.line === right.line;
}
