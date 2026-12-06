/**
 * @fileoverview Wire types.
 *
 * A mirror of the server's atlas model (src/model/types.ts) plus the view shapes the
 * API returns. Kept as a separate copy so the web build stays independent of the Node
 * build; if you change one, change both.
 */

export type NodeKind =
  | 'app'
  | 'zone'
  | 'module'
  | 'file'
  | 'function'
  | 'type'
  | 'endpoint'
  | 'service'
  | 'store';

export type EdgeKind =
  | 'contains'
  | 'imports'
  | 'references'
  | 'reads-from'
  | 'writes-to'
  | 'exposed-by'
  | 'protected-by';

export type Provenance = 'static' | 'docs' | 'ai';
export type Confidence = 'certain' | 'likely' | 'possible';
export type Zone = 'ui' | 'api' | 'logic' | 'data' | 'config' | 'test' | 'unknown';
export type SummarySource = 'docs' | 'ai' | null;

export type EndpointKind =
  | 'http-route'
  | 'server-action'
  | 'webhook'
  | 'cron'
  | 'queue'
  | 'realtime'
  | 'cli'
  | 'env'
  | 'file-read'
  | 'screen'
  | 'export'
  | 'port'
  /** A command the desktop app's own interface calls — a `#[tauri::command]`. */
  | 'ipc';

export type ServiceCategory =
  | 'payments'
  | 'ai'
  | 'email'
  | 'sms'
  | 'auth'
  | 'storage'
  | 'analytics'
  | 'search'
  | 'monitoring'
  | 'queue'
  | 'other';

export type StoreKind = 'sql' | 'nosql' | 'kv' | 'blob' | 'filesystem' | 'unknown';

export interface CodeSite {
  path: string;
  line: number;
  nodeId: string | null;
  snippet?: string;
}

export interface GuardInfo {
  name: string;
  how: 'middleware' | 'call' | 'decorator' | 'procedure' | 'config';
  provider: string;
  path: string | null;
  line: number | null;
  confidence: Confidence;
  /** How we know it turns a caller away — see `src/model/types.ts`. */
  basis?: 'refusal' | 'library' | 'session-read' | 'name';
  /** Where the refusal itself is, when it is not at `path:line`. */
  refusal?: CodeSite;
}

/** A door's one answer to "can a stranger use this?" — mirrors `src/model/types.ts`. */
export type AccessVerdict = 'checked' | 'intended-open' | 'unknown' | 'open';

/** The access verdict, its plain-English reason and the evidence for it. */
export interface DoorAccess {
  verdict: AccessVerdict;
  reason: string;
  receipt: CodeSite[];
  source: 'code' | 'convention' | 'intent-file';
  check?: string;
  matched?: boolean;
}

/** How many doors got each access verdict. */
export interface AccessCounts {
  checked: number;
  matched?: number;
  identityOnly?: number;
  intendedOpen: number;
  unknown: number;
  open: number;
}

/** Whether a safety headline can be given at all, and why not when it cannot. */
export interface AccessGate {
  readable: boolean;
  reason: string | null;
}

export interface EnvVarInfo {
  name: string;
  sites: CodeSite[];
  documented: boolean;
  secret: boolean;
  /** The runtime or host sets it — `NODE_ENV`, `PORT`, `VERCEL_URL`. */
  platform?: boolean;
}

export interface EndpointMeta {
  endpointKind: EndpointKind;
  method: string | null;
  route: string | null;
  framework: string;
  guards: GuardInfo[];
  writes: boolean;
  sites: CodeSite[];
  /**
   * When nothing checks this door, what explains it. Written by the analyzer so every
   * screen badges the same route the same way. Absent on atlases written before this
   * existed, which the UI treats exactly like `worth-a-look`.
   */
  open?: OpenVerdict;
  /**
   * The one access verdict every screen shows. Absent on atlases written before it
   * existed; the UI then falls back to the older reading of `guards` and `open`.
   */
  access?: DoorAccess;
  schedule?: string;
  vars?: EnvVarInfo[];
  envExample?: string | null;
}

export interface ServiceMeta {
  category: ServiceCategory;
  packages: string[];
  hosts: string[];
  sites: CodeSite[];
  external: boolean;
}

export interface StoreMeta {
  storeKind: StoreKind;
  client: string;
  tables: string[];
  /** Catalog rows the code queries. Optional: an atlas written before #86 has none. */
  catalogTables?: string[];
  reads: number;
  writes: number;
  sites: CodeSite[];
}

export interface ParamInfo {
  name: string;
  type: string;
  optional: boolean;
  rest?: boolean;
}

export interface FieldInfo {
  name: string;
  type: string;
  optional: boolean;
  /** Database tables only. */
  isId?: boolean;
  isUnique?: boolean;
}

export interface AtlasNode {
  id: string;
  kind: NodeKind;
  name: string;
  label: string | null;
  parentId: string | null;
  language: string | null;
  path: string | null;
  startLine: number | null;
  endLine: number | null;
  zone: Zone;
  summary: string | null;
  summarySource: SummarySource;
  docHash: string | null;
  bodyHash: string | null;
  hash: string;
  provenance: Provenance;
  meta: Record<string, unknown>;
}

export interface AtlasEdge {
  id: string;
  kind: EdgeKind;
  fromId: string;
  toId: string;
  weight: number;
  confidence: Confidence;
  provenance: Provenance;
  meta: Record<string, unknown>;
}

export interface LevelNode extends AtlasNode {
  mapMark?: import('../../src/model/map.js').MapMark;
  plumbing?: boolean;
  appPreview?: string[];
  childCount: number;
  drillable: boolean;
  outsideIn: number;
  outsideOut: number;
  preview: string[];
}

export interface LevelEdge {
  id: string;
  fromId: string;
  toId: string;
  weight: number;
  kinds: EdgeKind[];
}

/** One flow crossing the app's boundary at this level. */
export interface OutsideFlow {
  insideId: string;
  weight: number;
  /** True when the inside node calls out; false when the outside world calls in. */
  out: boolean;
  /**
   * What the flow is. `out` says which side the code is on, not which way the data
   * moves — a file that reads a table is the caller just as much as one that writes it
   * — so only the kind can point the arrowhead correctly (#90). Empty on an atlas
   * written before this existed, which draws the way it always did.
   */
  kinds?: EdgeKind[];
}

/** A store, service or endpoint this level talks to, drawn beyond the boundary line. */
export interface OutsideNeighbor {
  node: AtlasNode;
  mapMark?: import('../../src/model/map.js').MapMark;
  flows: OutsideFlow[];
  total: number;
}

export interface LevelView {
  levelId: string;
  self: AtlasNode | null;
  breadcrumb: AtlasNode[];
  nodes: LevelNode[];
  edges: LevelEdge[];
  outside: OutsideNeighbor[];
  truncated: boolean;
  totalChildren: number;
}

export interface NeighborLink {
  edge: AtlasEdge;
  other: AtlasNode;
  direction: 'in' | 'out';
}

export interface NodeView {
  node: AtlasNode;
  mapMark?: import('../../src/model/map.js').MapMark;
  breadcrumb: AtlasNode[];
  children: (AtlasNode & { plumbing?: boolean })[];
  incoming: NeighborLink[];
  outgoing: NeighborLink[];
  incomingTotal: number;
  outgoingTotal: number;
  /** The types this node names — the shapes of the data it works with. */
  typesUsed: AtlasNode[];
}

export interface AtlasStats {
  files: number;
  functions: number;
  types: number;
  modules: number;
  imports: number;
  references: number;
  linesOfCode: number;
  documentedFiles: number;
  documentedFunctions: number;
  staleDocs: number;
  aiSummaries: number;
  aiFiles: number;
  endpoints: number;
  routes: number;
  /** Unchecked with nothing explaining it — the number worth interrupting for. */
  unprotectedRoutes: number;
  /** Unchecked for a reason: a page, or the door people sign in through. */
  publicRoutes: number;
  /** Unchecked, but a file they import could not be read. Unknown, not open. */
  unreadableRoutes: number;
  /** Files that could not be parsed at all. */
  unreadFiles: number;
  /** How many URL doors got each access verdict. */
  access?: AccessCounts;
  /** Whether a safety headline can be given — see `AccessGate`. */
  accessGate?: AccessGate;
  services: number;
  externalServices: number;
  stores: number;
  envVars: number;
}

/** What kind of project this is — a different question from which framework it uses. */
export type Archetype = 'web-app' | 'service' | 'library' | 'pipeline' | 'analysis' | 'unknown';

export interface ArchetypeVerdict {
  archetype: Archetype;
  label: string;
  because: string[];
}

// --- what changed since the last run (issue #41) ---

/**
 * Whether the last run left anything this one could honestly be compared against.
 * `none` is a first analysis, `incomparable` is an atlas from a different version of the
 * tool or a different directory, and neither of them means "nothing changed".
 */
export type BaselineState = 'none' | 'incomparable' | 'compared';

export interface ChangeCounts {
  added: number;
  removed: number;
  changed: number;
}

/** One door that arrived, vanished or lost its lock. */
export interface DoorChange {
  id: string;
  /** `POST /api/users`, or the door's own name when it has no address. */
  name: string;
  endpointKind: EndpointKind;
  writes: boolean;
  path: string | null;
  line: number | null;
}

export interface AtlasChanges {
  baseline: BaselineState;
  because: string | null;
  since: string | null;
  total: ChangeCounts;
  byKind: Partial<Record<NodeKind, ChangeCounts>>;
  doors: {
    newTotal: number;
    newOpen: DoorChange[];
  /** New doors App Atlas couldn't tell about — named, never called open. */
  newUnclear?: DoorChange[];
    lostCheck: DoorChange[];
    removed: DoorChange[];
  };
}

/** One sentence about the week, plus the doors it is about. */
export interface ChangeNote {
  text: string;
  doors: DoorChange[];
}

/**
 * The sentences, written by the model layer rather than by this page — the command line
 * and this screen must never phrase the same week differently.
 */
export interface ChangeReport {
  tone: 'ok' | 'warn' | 'muted';
  headline: ChangeNote;
  lines: ChangeNote[];
}

export interface AtlasMeta {
  formatVersion: number;
  toolVersion: string;
  root: string;
  name: string;
  generatedAt: string;
  durationMs: number;
  languages: string[];
  frameworks: string[];
  /** Absent on atlases analyzed before archetypes existed; treat as `unknown`. */
  archetype?: ArchetypeVerdict;
  stats: AtlasStats;
  /** Absent on atlases analyzed before this existed; that is not "nothing changed". */
  changes?: AtlasChanges;
  warnings: string[];
}

/** One file nothing else in the app imports. See src/model/unimported.ts. */
export interface UnimportedFile {
  id: string;
  path: string;
  zone: Zone;
  loc: number;
  exportedNames: string[];
  summary: string | null;
  summarySource: SummarySource;
}

/**
 * The files nothing imports, or the reason there is no answer.
 *
 * `answered: false` with an empty list and `answered: true` with an empty list are
 * opposite facts about a repo, and the screen must never render them the same way.
 */
export interface UnimportedView {
  answered: boolean;
  because: string | null;
  /** The sentence, written by the model layer. Lower case; add the capital and stop. */
  headline: string | null;
  files: UnimportedFile[];
  total: number;
  considered: number;
  caveats: string[];
}

export interface OverviewView {
  meta: AtlasMeta;
  rootId: string;
  app: AtlasNode | null;
  topLevel: LevelNode[];
  whereToLookFirst: { node: AtlasNode; imports: number }[];
  zoneCounts: Record<string, number>;
  changes: ChangeReport | null;
  unimported: UnimportedView;
}

// --- the words layer (SPEC.md 5.5) ---

/** Whether explain-on-click is available at all; `--no-ai` turns it off. */
export interface AiStatus {
  enabled: boolean;
}

/** One app inside a workspace. Absent entirely for an ordinary single-app repo. */
export interface ScopeInfo {
  id: string;
  name: string;
  dir: string;
  kind: 'app' | 'library';
  /** How many problems this app's Report has, so the browser can open on the one that needs looking at. */
  problems?: number;
}

export interface ExplainResult {
  text: string;
  /** Which backend wrote it. Absent when the answer came from the cache. */
  backend?: string;
  cached: boolean;
}

// --- type explorer (SPEC.md 6.3) ---

export type TypeKind = 'interface' | 'type-alias' | 'enum' | 'class' | 'table';

/** What a column's *name* suggests it holds. Mirrors src/model/personal.ts. */
export type PersonalCategory =
  | 'contact'
  | 'person-name'
  | 'government-id'
  | 'financial'
  | 'location'
  | 'date-of-birth'
  | 'credential'
  | 'device'
  | 'health';

export interface PersonalColumn {
  column: string;
  category: PersonalCategory;
  /** `direct` — the word means one thing. `ambiguous` — it often means something else. */
  strength: 'direct' | 'ambiguous';
  /** The word that matched, which is the entire reason the mark is there. */
  matched: string;
}

export interface TypeField extends FieldInfo {
  /** The card this row points at, when that card is on screen. */
  linkTo: string | null;
  /** Tables only: the column's name suggests personal data. A name match, never a value. */
  personal?: PersonalColumn;
}

export interface TypeCard {
  id: string;
  name: string;
  typeKind: TypeKind;
  path: string | null;
  startLine: number | null;
  zone: Zone;
  fields: TypeField[];
  hiddenFields: number;
  summary: string | null;
  summarySource: SummarySource;
  usage: number;
  usageByZone: { zone: Zone; count: number }[];
  aliasOf: string | null;
  provider: string | null;
}

export interface TypeLink {
  id: string;
  fromId: string;
  toId: string;
  fields: string[];
  /** `declared` is a fact from the code or the schema; `name` is only a name match. */
  basis: 'declared' | 'name';
}

export interface TypeView {
  cards: TypeCard[];
  links: TypeLink[];
  total: number;
  tables: number;
}

// --- guided tours (SPEC.md 6.4) ---

export interface TourStep {
  id: string;
  title: string;
  /** Compiler facts in plain English. Never generated. */
  body: string;
  /** The node's own description, when it has one. */
  quote: string | null;
  quoteSource: SummarySource;
  focusIds: string[];
  levelId: string | null;
  codeId: string | null;
  tone?: 'warn';
}

export interface Tour {
  id: string;
  title: string;
  subtitle: string;
  kind: 'welcome' | 'flow';
  steps: TourStep[];
}

// --- where one way in leads (src/model/flow.ts) ---

export interface DoorSummary {
  id: string;
  name: string;
  endpointKind: EndpointKind;
  method: string | null;
  route: string | null;
  framework: string;
  writes: boolean;
  guards: GuardInfo[];
  /** The door's one access verdict, when the atlas has one. */
  access?: DoorAccess;
  /** False when no file in this repo was found on the other side of the door. */
  answered: boolean;
  path: string | null;
  line: number | null;
  summary: string | null;
  summarySource: SummarySource;
}

export interface DoorGroup {
  kind: EndpointKind;
  label: string;
  doors: DoorSummary[];
}

export interface DoorList {
  groups: DoorGroup[];
  total: number;
  unanswered: number;
}

export interface FlowStop {
  id: string;
  name: string;
  kind: 'function' | 'file';
  path: string | null;
  line: number | null;
  zone: Zone;
  summary: string | null;
  summarySource: SummarySource;
  /** 1 answers the door; 2 is what that names; and so on. */
  hop: number;
  /** How sure the link is, not how sure the code runs. Nothing static can say that. */
  confidence: Confidence;
}

export interface FlowLink {
  fromId: string;
  toId: string;
  confidence: Confidence;
}

export interface FlowExit {
  id: string;
  name: string;
  kind: 'store' | 'service';
  detail: string;
  writes: boolean;
  external: boolean;
  reachedBy: string[];
}

/** What the reader was not shown, said out loud. */
export interface FlowLimits {
  hitDepth: boolean;
  hitStops: boolean;
  exitsHidden: number;
}

export interface FlowView {
  door: DoorSummary;
  trigger: string;
  stops: FlowStop[];
  links: FlowLink[];
  exits: FlowExit[];
  limits: FlowLimits;
  maxHop: number;
}

// --- a pasted error, put on the map (src/model/errortrace.ts) ---

export type TraceLanguage = 'javascript' | 'python' | 'go' | 'dotnet' | 'java';

/** Why a frame could not be put on the map. */
export type UnplacedReason = 'dependency' | 'runtime' | 'unknown-file' | 'ambiguous' | 'minified';

/** What a source map said, when one was needed to place a frame. */
export interface MappedOrigin {
  bundlePath: string;
  bundleLine: number;
  bundleColumn: number | null;
  mapPath: string;
  source: string;
  line: number;
  name: string | null;
}

export interface ErrorFrame {
  raw: string;
  rawPath: string;
  line: number;
  column: number | null;
  functionName: string | null;
  language: TraceLanguage;
  order: number;
}

export interface PlacedFrame {
  frame: ErrorFrame;
  nodeId: string | null;
  nodeName: string | null;
  nodeKind: 'function' | 'file' | null;
  path: string | null;
  /** The line within `path`. Not `frame.line` when a source map moved this frame. */
  sourceLine: number | null;
  reason: UnplacedReason | null;
  candidates: string[];
  /** Set when a source map moved this frame out of build output. */
  mappedFrom: MappedOrigin | null;
  /** The runtime named one function and that line holds another — the two have drifted. */
  nameDrifted: boolean;
}

export interface DoorReach {
  door: DoorSummary;
  via: string[];
  viaNames: string[];
  hops: number;
  confidence: Confidence;
}

/** One of this project's files that imports the package a trace died inside. */
export interface DependencyImporter {
  nodeId: string;
  path: string;
  doors: DoorReach[];
}

/**
 * Where a trace with none of your code in it touches your code anyway — the files that
 * import the library it died in. A weaker claim than a placed frame: these are the files
 * that reach for that package, not the ones the failing call came from.
 */
export interface DependencyReach {
  packageName: string;
  frame: ErrorFrame;
  /** The dependency of yours that declares `packageName`, when you do not import it yourself. */
  via: string | null;
  /** Empty when nothing imports it, and when so many do that naming any would be picking. */
  importers: DependencyImporter[];
  /** How many files import it, listed or not. */
  total: number;
}

/** Words a model wrote about a path the compiler found. Always labelled as generated. */
export interface ErrorWords {
  text: string;
  backend?: string;
  cached: boolean;
  /** File names the model produced that were not on the path, and were dropped. */
  dropped: string[];
}

/** One real place in the codebase, suggested when there was no stack trace to follow. */
export interface StartingPoint {
  nodeId: string;
  name: string;
  kind: string;
  path: string | null;
}

export interface StartingPoints {
  picks: StartingPoint[];
  because: string | null;
  backend?: string;
}

export interface ErrorTraceResult {
  frames: PlacedFrame[];
  yours: PlacedFrame[];
  languages: TraceLanguage[];
  origin: PlacedFrame | null;
  doors: DoorReach[];
  searchTruncated: boolean;
  parsedNothing: boolean;
  /** A frame pointed into build output and no source map placed it. */
  needsSourceMap: boolean;
  /** Set only when nothing in the paste was your code and the package could be named. */
  intoDependency: DependencyReach | null;
}

/** A stack trace made of this project's own code, for an empty paste box. */
export interface ExampleTrace {
  /** The trace, innermost frame first, as a runtime prints it. */
  text: string;
  /** Which dialect it is written in, taken from the files it names. */
  language: TraceLanguage;
  /** The `path:line` of each frame, innermost first — real, unlike the error above them. */
  frames: string[];
}

export interface SourceSlice {
  path: string;
  startLine: number;
  endLine: number;
  code: string;
  truncated: boolean;
}

// --- boundary view (SPEC.md 6.1) ---

export interface BoundaryCard {
  id: string;
  name: string;
  detail: string;
  count: number;
  memberIds: string[];
  /** Present only on group cards — the nodes the card stands for, named. */
  members?: { id: string; name: string }[];
  nodeId: string | null;
  family: string;
  openCount?: number;
}

export interface BoundaryZone {
  zone: Zone;
  label: string;
  files: number;
}

export interface BoundaryFlow {
  fromId: string;
  toId: string;
  weight: number;
}

/** What the three columns are called for this kind of project. Geometry never changes; words do. */
export interface BoundaryCaptions {
  inputs: string;
  app: string;
  outputs: string;
}

export interface BoundaryView {
  appName: string;
  picture: import('../../src/model/map.js').MapPicture;
  archetype?: Archetype;
  captions: BoundaryCaptions;
  inputs: BoundaryCard[];
  zones: BoundaryZone[];
  outputs: BoundaryCard[];
  flows: BoundaryFlow[];
  summary: {
    endpoints: number;
    /** Red doors (with verdicts) — "couldn't tell" is never counted here. */
    openRoutes: number;
    /** The four verdict counts, when the atlas has them. */
    access?: AccessCounts;
    /** Whether a safety headline can be given at all. */
    accessGate?: AccessGate;
    externalServices: number;
    stores: number;
    envVars: number;
  };
}

// --- security badges (SPEC.md 6.6) ---

export type Protection = 'protected' | 'likely' | 'open';

export interface RouteInsight {
  id: string;
  name: string;
  method: string | null;
  route: string | null;
  endpointKind: EndpointKind;
  framework: string;
  writes: boolean;
  protection: Protection;
  /** When nothing checks this door, what explains it. `null` when something does. */
  open: OpenVerdict | null;
  /** The one access verdict every screen shows. Absent on atlases written before it. */
  access?: DoorAccess | null;
  guards: GuardInfo[];
  sites: CodeSite[];
}

export interface ServiceInsight {
  id: string;
  name: string;
  category: string;
  evidence: string[];
  callSites: number;
  sends: boolean;
  sites: CodeSite[];
}

export interface StoreInsight {
  id: string;
  name: string;
  client: string;
  storeKind: string;
  tables: string[];
  reads: number;
  writes: number;
}

/** One table and what the migrations say protects its rows. `rls: null` is unknown, not "off". */
export interface TableProtectionInsight {
  id: string;
  name: string;
  declared: boolean;
  rls: {
    enabled: boolean;
    policyCount: number;
    commands: string[];
  } | null;
  path: string | null;
  line: number | null;
}

/**
 * Why a door with no visible check is that way. `worth-a-look` is the absence of an
 * explanation, which is the only one of these that belongs in a headline.
 *
 * Mirrors `OpenKind` in src/model/types.ts, and must keep mirroring it: this copy
 * lagging three kinds behind is how an unchecked door came to wear a badge reading
 * "checked" (#161) — every kind missing here fell through a switch to the fallback
 * written for guarded routes.
 */
export type OpenKind =
  | 'worth-a-look'
  | 'page'
  | 'auth-mount'
  | 'unreadable'
  | 'generated'
  | 'unlinked'
  | 'declared-public'
  | 'in-test'
  | 'identity-only';

export interface OpenVerdict {
  kind: OpenKind;
  because: string | null;
}

export interface InsightsView {
  auth: {
    total: number;
    protectedCount: number;
    likelyCount: number;
    openCount: number;
    publicCount: number;
    unreadableCount: number;
    unread: { path: string; because: string }[];
    routes: RouteInsight[];
    /** The four verdict counts, when the atlas has them. */
    access?: AccessCounts;
    /** Whether a safety headline can be given; its reason when not. */
    accessGate?: AccessGate;
  };
  services: ServiceInsight[];
  stores: StoreInsight[];
  tables: {
    total: number;
    unprotected: number;
    locked: number;
    unknown: number;
    list: TableProtectionInsight[];
  };
  env: {
    exampleFile: string | null;
    total: number;
    undocumented: EnvVarInfo[];
    vars: EnvVarInfo[];
  };
}

// The Report as returned by the local server. Keep in sync with src/model/report.ts.

/** The six launch questions, by a stable id a script can rely on. */
export type QuestionId = 'strangers' | 'other-users' | 'secrets' | 'bill' | 'webhooks' | 'data-goes';

/**
 * How one question came out.
 *
 * - `problem`: at least one item App Atlas can prove, with the stranger sentence or a table rule.
 * - `couldnt-tell`: nothing proven, but something it couldn't read far enough to clear.
 * - `fine`: it looked, could read everything relevant, and found nothing.
 * - `not-applicable`: nothing to ask about (no webhooks, no paid services).
 * - `no-verdict`: the verdict gate is closed — App Atlas can't read how this app takes
 *   requests, so it won't answer the door questions at all (see `AccessGate`).
 * - `info`: question 6, which describes rather than judges.
 */
export type QuestionStatus = 'problem' | 'couldnt-tell' | 'fine' | 'not-applicable' | 'no-verdict' | 'info';

/** What a line under a question is: something proven, an honest gap, or a plain fact (question 6). */
export type ItemKind = 'problem' | 'couldnt-tell' | 'info';

/** One piece of evidence: where to look, and the code as written. */
export interface ReceiptLine {
  path: string;
  line: number;
  /** The expression as written, trimmed. Absent when the analyzer kept only the location. */
  code?: string;
}

/**
 * What pressing "This is intended" writes to the project's `atlas.json`. The analyzer
 * reads it on the next run (see `IntentFile`), so the item stops being raised and the
 * door shows as open on purpose, with the reason the owner gave.
 *
 * - `intended`: one door, `"POST /api/demo": "<reason>"`.
 * - `guards`: a function name that is the project's own check (for "calls requireX, which
 *   is named like a check, but App Atlas couldn't read it").
 * - `public`: a route pattern that is open on purpose.
 * - `tables`: a table or view with its current read audience and a reason.
 * - `secrets`: a door that sends a key to the browser on purpose, with the reason.
 */
export interface IntentAction {
  key: 'intended' | 'guards' | 'public' | 'tables' | 'secrets';
  /** The door (`POST /api/demo`), the function name, or the pattern. */
  value: string;
  /** A starting reason for `intended`, for the person or agent to edit. */
  reason?: string;
  /** Who can currently read all rows in a table or view. */
  read?: 'anyone' | 'signed-in';
}

/** One line under a question. */
export interface ReportItem {
  /** Stable across runs while the thing it is about exists: `strangers:POST /api/demo`. */
  id: string;
  question: QuestionId;
  /**
   * Other questions this item also answers: an open door that calls a paid API is the
   * bill (its question) and strangers too. Listed under each; count it once, by `id`.
   */
  also?: QuestionId[];
  kind: ItemKind;
  /** What it is about, short: `POST /api/demo`, `tasks table`, `STRIPE_SECRET_KEY`. */
  title: string;
  /** The finding in one or two plain sentences — the stranger sentence, a table rule, a gap. */
  sentence: string;
  /** How App Atlas knows: the lines a reader can open. Never empty for a `problem`. */
  receipt: ReceiptLine[];
  /** Text to paste into a coding agent. Present on problems and on gaps an agent can resolve. */
  fixPrompt?: string;
  /** What "This is intended" would record, when the thing can be declared intended. */
  intent?: IntentAction;
  /** The atlas node "Show me" opens the map on. */
  nodeId: string | null;
  /** Higher sorts first within "look at this". Problems only. */
  weight: number;
}

/** One of the six questions and everything under it. */
export interface ReportQuestion {
  id: QuestionId;
  /** 1–6, the order every surface shows them in. */
  number: number;
  /** The question as a reader would ask it. */
  question: string;
  status: QuestionStatus;
  /** The answer in one line: "2 doors let anyone change data", "No secret keys reach the browser". */
  answer: string;
  /** Every item, problems first, then gaps, then info. */
  items: ReportItem[];
}

/** The four ways an app's users can use a table. */
export type TableOperation = 'select' | 'insert' | 'update' | 'delete';

/** One table and the audience, state and evidence for each operation in the grid. */
export interface ReportTable {
  id: string;
  name: string;
  cells: Record<TableOperation, ReportTableCell>;
}

/** The row rule and its receipts, plus any Report findings about the operation. */
export interface ReportTableCell {
  label: 'Anyone' | 'Signed-in users' | 'Only their own rows' | 'Staff only' | 'Nobody' | "Couldn't tell";
  status: 'problem' | 'couldnt-tell' | 'fine';
  rule: string;
  receipt: ReceiptLine[];
  itemIds: string[];
  intended?: { reason: string; file: string };
}

/** The whole report. */
export interface Report {
  format: 1;
  app: string;
  root: string;
  generatedAt: string;
  toolVersion: string;
  /** The commit analyzed, when the repo is under git. */
  commit: string | null;
  /** One line: "2 problems to look at · 5 things App Atlas couldn't tell". */
  headline: string;
  /** Whether door verdicts could be given at all; the reason when not. */
  gate: AccessGate;
  /** The door tally behind the door questions. */
  doors: AccessCounts | null;
  /** Always six, in order. */
  questions: ReportQuestion[];
  /** Present when there are migrations with table rules to show. */
  tables?: ReportTable[];
  /** Views whose current read audience an owner approved. */
  approvedViews?: string[];
  /** Languages skipped unless the user asks to include them. */
  coverage?: { skippedLanguages: string[] };
  /** Ids of the problems to look at first: at most five, most serious first. */
  lookAtThis: string[];
  /** How many problems there are in all, so a surface can say "and 3 more". */
  problemCount: number;
  couldntTellCount: number;
  /** atlas.json entries that match nothing in this run, in plain words. */
  intentWarnings: string[];
  /** Filled by `check --since`: what is new and what was fixed since that commit. */
  since?: ReportDiff;
}

/** Two reports compared by item id (mirror of src/model/report.ts). */
export interface ReportDiff {
  ref: string;
  commit: string | null;
  newProblems: ReportItem[];
  fixed: ReportItem[];
  newCouldntTell: ReportItem[];
  clearedCouldntTell: ReportItem[];
  /** Quiet now only because atlas.json says it is meant to be like that; not a code fix. */
  markedIntended?: ReportItem[];
  /** A problem before, couldn't tell now: no longer proven, and not a fix. */
  lostEvidence?: ReportItem[];
}
