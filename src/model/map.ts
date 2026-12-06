/**
 * @fileoverview Turns existing analysis into map colours, door groups, and visible files.
 *
 * The map is the proof behind the Report, so where the two talk about the same table they
 * must say the same thing: a table's colour and sentence come from the Report's own items
 * (which already honour `atlas.json`'s shared-on-purpose tables and views that bypass row
 * rules), and the table rules are only read directly for a table the Report says nothing
 * about. On-device storage is left out of "where data goes" for the same reason.
 */
import type { AtlasGraph } from './graph.js';
import { buildReport, ON_DEVICE, reportItems, tableName, type ReportItem } from './report.js';
import type { AtlasMeta, AtlasNode, CodeSite, EndpointMeta, ServiceMeta, StoreMeta } from './types.js';
import { broadTableWrite, TABLE_OPERATIONS, type TableRules } from './tables.js';

/** The four sections that explain how a door is reached. */
export type DoorAudience = 'anyone' | 'signed-in' | 'machines' | 'unknown';

/** The check result behind a map colour, independent of the last run. */
export type MapState = 'fine' | 'unknown' | 'problem';

/** The facts shown on a card, with change tracked separately so it cannot hide a problem. */
export interface MapMark {
  state: MapState | null;
  changed: boolean;
  /**
   * The words for a door's state when "Fine" would say too little: "Checked" for a door
   * whose code turns strangers away, "Open on purpose" for one that is public by design.
   * Same colour, different promise, so the card says which.
   */
  label?: string;
}

/** A clickable map card with a short explanation and the source locations behind it. */
export interface MapCard extends MapMark {
  id: string;
  title: string;
  kind: 'door' | 'table' | 'store' | 'service' | 'secret';
  detail: string;
  explanation?: string;
  evidence: Pick<CodeSite, 'path' | 'line' | 'snippet'>[];
}

/** The app-level picture shared by the Map and a link from the Report. */
export interface MapPicture {
  doors: Record<DoorAudience, MapCard[]>;
  sources: MapCard[];
  places: MapCard[];
  secrets: MapCard[];
}

const MACHINE_DOORS = new Set(['webhook', 'cron', 'queue', 'worker', 'ipc', 'cli', 'export']);
const ACCESS = { checked: 'fine', 'intended-open': 'fine', unknown: 'unknown', open: 'problem' } as const;
const PRIORITY = { problem: 0, unknown: 1, fine: 3 };
/** The same four words every surface uses for door verdicts (`ACCESS_WORDS`). */
const DOOR_LABELS: Partial<Record<keyof typeof ACCESS, string>> = { checked: 'Checked', 'intended-open': 'Open on purpose' };

/** Groups machine-triggered doors by how they are used, and human-facing doors by recorded access. */
export function doorAudience(door: Pick<EndpointMeta, 'endpointKind' | 'access'>): DoorAudience {
  if (MACHINE_DOORS.has(door.endpointKind)) return 'machines';
  switch (door.access?.verdict) {
    case 'open':
    case 'intended-open':
      return 'anyone';
    case 'checked':
      return 'signed-in';
    default:
      return 'unknown';
  }
}

/** Indexes the existing findings once, so the app picture and files use the same colours. */
export function mapFacts(meta: AtlasMeta) {
  const comparison = meta.changes?.baseline === 'compared' ? meta.changes : null;
  const changed = new Set(comparison?.changedIds);
  for (const door of comparison?.doors.lostCheck ?? []) changed.add(door.id);
  const secretPaths = new Set((meta.secretFindings ?? []).map((finding) => finding.path));
  return {
    secretPaths,
    mark(node: AtlasNode): MapMark {
      let state: MapState | null = null;
      if (node.kind === 'endpoint') {
        const door = node.meta as unknown as EndpointMeta;
        state = door.access ? ACCESS[door.access.verdict] : doorAudience(door) === 'unknown' || door.endpointKind === 'webhook' ? 'unknown' : null;
        const label = door.access ? DOOR_LABELS[door.access.verdict] : undefined;
        if (label) return { state, changed: changed.has(node.id), label };
      }
      if (node.kind === 'type' && node.meta.typeKind === 'table') {
        state = tableRule(node.name, node.meta.tableRules as TableRules | undefined).state;
      }
      if (node.path && secretPaths.has(node.path) && node.kind === 'file') state = 'problem';
      return { state, changed: changed.has(node.id) };
    },
  };
}

/** Checks whether a file is normally hidden, retaining anything the Report needs to show. */
export function isMapPlumbing(file: AtlasNode, mark: MapMark): boolean {
  return file.kind === 'file' && mark.state !== 'problem' && (
    file.zone === 'config' || file.zone === 'test' || file.meta.generated === true ||
    file.meta.typeOnly === true || /\.d\.[cm]?ts$/i.test(file.name)
  );
}

/** Builds the readable app picture using the same ids and evidence as the Report. */
export function buildMapPicture(graph: AtlasGraph): MapPicture {
  const doors: MapPicture['doors'] = { anyone: [], 'signed-in': [], machines: [], unknown: [] };
  const sources: MapCard[] = [];
  const places: MapCard[] = [];
  const secrets: MapCard[] = [];
  const { secretPaths, mark } = mapFacts(graph.meta);
  const evidence = (sites: CodeSite[]): MapCard['evidence'] => {
    const rows = sites.map(({ path, line, snippet }) => ({
      path, line, ...(snippet && !secretPaths.has(path) ? { snippet } : {}),
    }));
    return [...new Map(rows.map((row) => [`${row.path}:${row.line}`, row])).values()].slice(0, 6);
  };

  for (const node of graph.nodesOfKind('endpoint')) {
    const door = node.meta as unknown as EndpointMeta;
    if (node.zone === 'test' || ['env', 'file-read'].includes(door.endpointKind)) continue;
    if (door.endpointKind === 'export' && door.framework !== 'function') continue;
    // The table card explains generated database access in the app picture. A
    // Report link can still open its exact door directly through the Trace API.
    if (door.framework === 'Supabase PostgREST') continue;
    if (door.generatedEntry && door.access?.verdict !== 'open') continue;
    const audience = doorAudience(door);
    doors[audience].push({
      ...mark(node), id: node.id, title: door.endpointKind === 'cron' ? 'Scheduled job' : node.name, kind: 'door',
      detail: door.endpointKind === 'webhook' ? 'Webhook' : door.schedule ?? '',
      explanation: door.access?.reason,
      evidence: evidence([...(door.access?.receipt ?? []), ...door.sites]),
    });
  }

  // What the Report says about each table, so the two can never disagree.
  const reported = new Map<string, ReportItem>();
  for (const item of reportItems(buildReport({ meta: graph.meta, nodes: graph.allNodes(), edges: graph.allEdges() }))) {
    if (!item.nodeId || item.kind === 'info') continue;
    const held = reported.get(item.nodeId);
    if (!held || (held.kind !== 'problem' && item.kind === 'problem')) reported.set(item.nodeId, item);
  }
  for (const node of graph.nodesOfKind('type')) {
    if (node.meta.typeKind !== 'table') continue;
    const item = reported.get(node.id);
    const rule = tableRule(node.name, node.meta.tableRules as TableRules | undefined);
    // A table with no row rules at all (D1, a plain Postgres app) isn't something App
    // Atlas "couldn't tell" about: the browser never reaches it directly, and the doors in
    // front of it carry the verdict. Only Supabase-style row rules get a colour here.
    const hasRules = Boolean(node.meta.tableRules);
    const state: MapState | null = item
      ? (item.kind === 'problem' ? 'problem' : 'unknown')
      : node.meta.sharedOnPurpose ? 'fine' : !hasRules ? null : rule.state === 'problem' ? 'unknown' : rule.state;
    const sites = item ? item.receipt.map(({ path, line }) => ({ path, line, nodeId: node.id })) : rule.sites;
    places.push({
      state, changed: mark(node).changed, id: node.id, title: tableName(node.name), kind: 'table',
      detail: item ? item.sentence : hasRules && node.meta.sharedOnPurpose ? `Read is intended (atlas.json) — ${(node.meta.sharedOnPurpose as { reason: string }).reason}`
        : hasRules ? rule.text : 'A table your app keeps; the doors in front of it decide who reaches it.',
      evidence: evidence(sites.length || !node.path ? sites : [{ path: node.path, line: node.startLine ?? 1, nodeId: node.id }]),
    });
  }
  for (const node of graph.nodesOfKind('store')) {
    const store = node.meta as unknown as StoreMeta;
    // The visitor's own browser storage stays on their device: not a place data goes.
    if (ON_DEVICE.has(store.client)) continue;
    const archetype = graph.meta.archetype?.archetype;
    if ((archetype === 'pipeline' || archetype === 'analysis') && store.reads > 0) {
      sources.push({
        ...mark(node), id: node.id, title: node.name, kind: 'store',
        detail: `${store.reads} ${store.reads === 1 ? 'read' : 'reads'}`, evidence: evidence(store.sites),
      });
      if (!store.writes) continue;
    }
    places.push({
      ...mark(node), id: node.id, title: node.name, kind: 'store',
      detail: store.tables.length ? `${store.tables.length} ${store.tables.length === 1 ? 'table' : 'tables'}` : store.client,
      evidence: evidence(store.sites),
    });
  }
  for (const node of graph.nodesOfKind('service')) {
    const service = node.meta as unknown as ServiceMeta;
    places.push({
      ...mark(node), id: node.id, title: node.name, kind: 'service',
      detail: service.hosts[0] ?? service.packages[0] ?? 'Outside service',
      evidence: evidence(service.sites),
    });
  }
  const filesByPath = new Map(graph.nodesOfKind('file').map((file) => [file.path, file]));
  for (const finding of graph.meta.secretFindings ?? []) {
    const file = filesByPath.get(finding.path);
    if (!file) continue;
    let card = secrets.find((entry) => entry.id === file.id);
    if (!card) {
      card = { ...mark(file), id: file.id, title: file.name, kind: 'secret', detail: 'Secret exposed', evidence: [] };
      secrets.push(card);
    }
    card.evidence.push({ path: finding.path, line: finding.line });
  }
  return {
    doors: { anyone: sortCards(doors.anyone), 'signed-in': sortCards(doors['signed-in']), machines: sortCards(doors.machines), unknown: sortCards(doors.unknown) },
    sources: sortCards(sources),
    places: sortCards(places),
    secrets: sortCards(secrets),
  };
}

function sortCards(cards: MapCard[]): MapCard[] {
  const rank = (card: MapCard) => card.state ? PRIORITY[card.state] : 3;
  return cards.sort((a, b) => rank(a) - rank(b) || Number(b.changed) - Number(a.changed) || a.title.localeCompare(b.title));
}

/** Takes the clearest finding from the row rules, keeping the source lines that prove it. */
function tableRule(name: string, rules: TableRules | undefined): { state: MapState; text: string; sites: CodeSite[] } {
  if (!rules) return { state: 'unknown', text: 'Couldn’t tell who can read or change rows.', sites: [] };
  const writes = (['update', 'delete', 'insert'] as const).flatMap((operation) => {
    const rule = rules[operation];
    const broad = broadTableWrite(name, operation, rule.kind);
    if (!broad) return [];
    const text = broad.replace(` in ${name}`, '').replace(` into ${name}`, '')
      .replace('update every row', 'change every row').replace('insert rows', 'add rows');
    return [{ public: rule.kind === 'public-write', text, sites: rule.receipt }];
  });
  const broadest = writes.find((write) => write.public) ?? writes[0];
  if (broadest) return { state: 'problem', text: capitalize(broadest.text), sites: broadest.sites };
  const read = rules.select;
  if (read.kind === 'no-rls') {
    // The table privileges decide it then; claim only what a browser role still holds.
    const reachable = TABLE_OPERATIONS.some((op) => (rules[op].privileges?.anon ?? 'yes') !== 'no' || (rules[op].privileges?.authenticated ?? 'yes') !== 'no');
    if (!reachable) return { state: 'fine', text: 'Row rules are off, but the app’s public and signed-in access to this table is taken away.', sites: read.receipt };
    if (TABLE_OPERATIONS.some((op) => rules[op].privileges)) return { state: 'unknown', text: 'Row rules are off; who can reach it depends on the table’s permissions.', sites: read.receipt };
    return { state: 'problem', text: 'Row rules are off. Anyone with the public key can change every row.', sites: read.receipt };
  }
  if (read.kind === 'public-read') return { state: 'unknown', text: 'Anyone with the public key can read every row.', sites: read.receipt };
  if (read.kind === 'signed-in-all-rows') return { state: 'unknown', text: 'Any signed-in user can read every row.', sites: read.receipt };
  const unresolved = TABLE_OPERATIONS.find((operation) => rules[operation].kind === 'other');
  if (unresolved) return { state: 'unknown', text: 'Couldn’t tell who can read or change rows.', sites: rules[unresolved].receipt };
  const owners = TABLE_OPERATIONS.some((operation) => rules[operation].kind === 'owner-only');
  const staff = TABLE_OPERATIONS.some((operation) => rules[operation].kind === 'staff-only');
  return {
    state: 'fine', text: staff && owners ? 'Row rules check for staff or the owner of the row.'
      : staff ? 'Row rules check for a staff role.' : owners ? 'Row rules limit users to their own rows.' : 'Row rules keep this table out of the browser.',
    sites: TABLE_OPERATIONS.flatMap((operation) => rules[operation].receipt),
  };
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1) + '.';
}
