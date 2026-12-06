/** @fileoverview Keeps file cards and their connections readable as a person drills into the map. */
import type { EdgeKind, LevelEdge, LevelNode, LevelView, OutsideNeighbor } from './types';

/**
 * The four relationships an arrow can stand for, collapsed to the three a reader has to
 * tell apart. `imports` and `references` are both "this code needs that code" and are
 * drawn alike; reading a database and writing one are not alike at all, and used to be.
 */
export type ArrowKind = 'uses' | 'reads' | 'writes' | 'both';

export interface ArrowStyle {
  kind: ArrowKind;
  /** The word for it, used on the key. */
  word: string;
  /** What it means, in the reader's terms rather than the graph's. */
  means: string;
  stroke: string;
  /** Darker, for the arrows touching whatever is selected. */
  strokeLit: string;
  /** Which end of the line carries the arrowhead — the end the data arrives at. */
  head: 'start' | 'end' | 'both';
}

const INK = 'var(--map-arrow)';
const INK_LIT = 'var(--ink-soft)';

/**
 * A read points at the code, not at the database.
 *
 * `reads-from` is stored with the file as `fromId` and the store as `toId` — correct as
 * a sentence ("this file reads from Postgres") and backwards as a picture, because an
 * arrow means "this goes there". Every read edge was telling the reader that their data
 * flows into the database it is being loaded out of. The stored direction is left alone
 * — the boundary view, the security screen and the MCP tools all read it as a sentence
 * — and only the arrowhead moves to the end the data actually arrives at.
 */
export const ARROWS: ArrowStyle[] = [
  {
    kind: 'uses',
    word: 'uses',
    means: 'imports or calls the thing it points at',
    stroke: INK,
    strokeLit: INK_LIT,
    head: 'end',
  },
  {
    kind: 'reads',
    word: 'reads',
    means: 'data comes out of the thing at the blunt end',
    stroke: INK,
    strokeLit: INK_LIT,
    head: 'start',
  },
  {
    kind: 'writes',
    word: 'writes',
    means: 'data goes into the thing it points at',
    stroke: INK,
    strokeLit: INK_LIT,
    head: 'end',
  },
  {
    kind: 'both',
    word: 'reads and writes',
    means: 'data moves both ways',
    stroke: INK,
    strokeLit: INK_LIT,
    head: 'both',
  },
];

const BY_KIND = new Map(ARROWS.map((arrow) => [arrow.kind, arrow]));

export function arrowKindOf(kinds: EdgeKind[] | undefined): ArrowKind {
  const reads = kinds?.includes('reads-from') ?? false;
  const writes = kinds?.includes('writes-to') ?? false;
  if (reads && writes) return 'both';
  if (reads) return 'reads';
  if (writes) return 'writes';
  return 'uses';
}

export function arrowStyle(kinds: EdgeKind[] | undefined): ArrowStyle {
  return BY_KIND.get(arrowKindOf(kinds)) ?? ARROWS[0];
}

/**
 * The number on an arrow, with the thing it counts attached.
 *
 * A bare `15` was two different quantities sharing a glyph: on an import edge it is how
 * many file-to-file connections were rolled up into the one line, and on a database edge
 * it is how many call sites do the querying. Fifteen connections and fifteen call sites
 * are not the same fact, so neither is written as fifteen.
 */
export function edgeLabel(kinds: EdgeKind[] | undefined, weight: number): string {
  const plural = weight === 1 ? '' : 's';
  switch (arrowKindOf(kinds)) {
    case 'reads':
      return `${weight} read${plural}`;
    case 'writes':
      return `${weight} write${plural}`;
    case 'both':
      return `${weight} quer${weight === 1 ? 'y' : 'ies'}`;
    default:
      return kinds?.length === 1 && kinds[0] === 'imports'
        ? `${weight} import${plural}`
        : `${weight} use${plural}`;
  }
}

/** One labeled group of cards that will fit at a readable size. */
export interface FilePage {
  label: string;
  nodes: LevelNode[];
}

/** The cards and connections visible on the current Files page. */
export interface ShownLevel {
  levelId: string;
  nodes: LevelNode[];
  edges: LevelEdge[];
  outside: OutsideNeighbor[];
  hiddenTotal: number;
  visibleCount: number;
  pages: FilePage[];
  pageIndex: number;
}

const MAX_PAGE = 9;
const PAGE_LABELS: Partial<Record<LevelNode['kind'], string>> = {
  module: 'Folders', file: 'Files', function: 'Functions', type: 'Types',
  endpoint: 'Doors', store: 'Data stores', service: 'Services',
};

function filePages(nodes: LevelNode[]): FilePage[] {
  if (nodes.length <= MAX_PAGE) return [{ label: 'All', nodes }];
  const byKind = new Map<LevelNode['kind'], LevelNode[]>();
  for (const node of nodes) {
    const group = byKind.get(node.kind) ?? [];
    group.push(node);
    byKind.set(node.kind, group);
  }
  const pages: FilePage[] = [];
  for (const [kind, group] of byKind) {
    const label = PAGE_LABELS[kind] ?? 'Other';
    for (let start = 0; start < group.length; start += MAX_PAGE) {
      const end = Math.min(start + MAX_PAGE, group.length);
      pages.push({ label: group.length > MAX_PAGE ? `${label} ${start + 1}–${end}` : label, nodes: group.slice(start, end) });
    }
  }
  return pages;
}

/** Hides plumbing, pages large folders by kind, and keeps connections only to visible cards. */
export function filterLevel(level: LevelView, showAllFiles: boolean, page: number | null = null, focusId?: string | null): ShownLevel {
  const files = level.nodes.filter((node) => node.kind !== 'zone');
  const candidates = files.filter((node) => showAllFiles || !node.plumbing || node.id === focusId)
    .map((node) => showAllFiles ? node : { ...node, preview: node.appPreview ?? node.preview });
  const pages = filePages(candidates);
  const focusPage = pages.findIndex((group) => group.nodes.some((node) => node.id === focusId));
  const pageIndex = Math.max(0, Math.min(page ?? focusPage, pages.length - 1));
  const nodes = pages[pageIndex].nodes;
  const visible = new Set(nodes.map((node) => node.id));
  const edges = level.edges.filter((edge) => visible.has(edge.fromId) && visible.has(edge.toId));

  const outside: OutsideNeighbor[] = [];
  for (const neighbor of level.outside) {
    if (neighbor.node.kind === 'endpoint' && neighbor.node.meta.endpointKind === 'env') continue;
    const flows = neighbor.flows.filter((flow) => visible.has(flow.insideId));
    if (flows.length === 0) continue;
    outside.push({ ...neighbor, flows, total: flows.reduce((sum, flow) => sum + flow.weight, 0) });
  }

  return { levelId: level.levelId, nodes, edges, outside, hiddenTotal: files.length - candidates.length,
    visibleCount: candidates.length, pages, pageIndex };
}

/**
 * How many arrows are drawn before the rest go behind a control.
 *
 * A file level of a 238-file repo has thousands of connections in it, and an unfiltered
 * canvas of them is spaghetti whatever the arrows look like. The heaviest are kept
 * because a rolled-up edge standing for forty imports is a fact about the architecture,
 * while a single reference is a fact about one line.
 *
 * The layout never sees this cap — elk is given every edge, so turning the rest back on
 * moves nothing on screen. Spatial memory is a feature (SPEC.md principle 4), and a
 * picture that rearranged itself when you asked to see more of it would spend it.
 */
export const ARROW_BUDGET = 40;

/**
 * The arrows to draw: the heaviest, plus every one touching the selection.
 *
 * The exception matters more than the rule. "What is this connected to" is the question a
 * click asks, and answering it with the subset that happened to be heavy would be a worse
 * lie than the spaghetti.
 */
export function budgetEdges(edges: LevelEdge[], selectedId: string | null, showAll: boolean): LevelEdge[] {
  if (showAll || edges.length <= ARROW_BUDGET) return edges;
  const heaviest = [...edges].sort((a, b) => b.weight - a.weight).slice(0, ARROW_BUDGET);
  const kept = new Set(heaviest.map((edge) => edge.id));
  return edges.filter(
    (edge) => kept.has(edge.id) || edge.fromId === selectedId || edge.toId === selectedId,
  );
}

/**
 * Below this many arrows every one carries its label without being asked.
 *
 * The label used to appear only on arrows touching the selection, which made a property
 * of the edge look like a property of the click. On a level small enough to read, they
 * are simply all on.
 */
export const LABEL_EVERYTHING_BELOW = 14;
