/**
 * @fileoverview Tiny API client for the local atlas server.
 */
import type {
  AiStatus,
  AtlasNode,
  BoundaryView,
  DoorList,
  ErrorTraceResult,
  ErrorWords,
  ExampleTrace,
  ExplainResult,
  FlowView,
  InsightsView,
  IntentAction,
  Report,
  LevelView,
  NodeView,
  OverviewView,
  ScopeInfo,
  StartingPoints,
  SourceSlice,
  TableOperation,
  Tour,
  TypeView,
} from './types';

/**
 * Which app in a workspace every request is about.
 *
 * A module-level value rather than a parameter threaded through twelve call sites: the
 * scope is a property of the whole screen, and every request that crossed while it was
 * changing would be answering the wrong question anyway.
 */
let currentScope = '';

export function setScope(id: string): void {
  currentScope = id;
}

async function get<T>(path: string): Promise<T> {
  const url = currentScope ? `${path}${path.includes('?') ? '&' : '?'}scope=${encodeURIComponent(currentScope)}` : path;
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `Request failed: ${res.status}`);
  }
  return (await res.json()) as T;
}

/** The apps in this workspace. Empty for an ordinary repo, which hides the switcher. */
export async function fetchScopes(): Promise<ScopeInfo[]> {
  const { scopes } = await get<{ scopes: ScopeInfo[] }>('/api/scopes');
  return scopes;
}

/** Reads the six questions and their evidence for the currently selected app. */
export function fetchReport(): Promise<Report> {
  return get<Report>('/api/report');
}

/** Records the owner's reason and says whether it took effect in the rechecked report. */
export function saveIntent(action: IntentAction): Promise<{ report: Report; applied: boolean; warning?: string }> {
  return post('/api/intent', { action });
}

/** Opens the code at a cited location, which can differ from the thing shown on the Map. */
export function fetchReceiptSource(itemId: string, index: number): Promise<SourceSlice> {
  return get<SourceSlice>(`/api/source?item=${encodeURIComponent(itemId)}&receipt=${index}`);
}

/** Opens the migration at one cited line behind a table cell. */
export function fetchTableReceiptSource(tableId: string, operation: TableOperation, index: number): Promise<SourceSlice> {
  return get<SourceSlice>(`/api/source?table=${encodeURIComponent(tableId)}&operation=${operation}&receipt=${index}`);
}

export function fetchOverview(): Promise<OverviewView> {
  return get<OverviewView>('/api/overview');
}

export function fetchBoundaries(): Promise<BoundaryView> {
  return get<BoundaryView>('/api/boundaries');
}

export function fetchInsights(): Promise<InsightsView> {
  return get<InsightsView>('/api/insights');
}

export function fetchTypes(): Promise<TypeView> {
  return get<TypeView>('/api/types');
}

export async function fetchTours(): Promise<Tour[]> {
  const { tours } = await get<{ tours: Tour[] }>('/api/tours');
  return tours;
}

/**
 * The walkthrough for one thing the reader opened, or null when there is none.
 *
 * A 404 here is an ordinary answer — a door with nothing behind it has nothing to walk
 * through — so it is not treated as a failure.
 */
export async function fetchTourFor(id: string): Promise<Tour | null> {
  try {
    return await get<Tour>(`/api/tour?id=${encodeURIComponent(id)}`);
  } catch {
    return null;
  }
}

/** Every way into the app, for the list the trace view is chosen from. */
export function fetchDoors(): Promise<DoorList> {
  return get<DoorList>('/api/doors');
}

/** Where one door leads, followed when the reader picks it and not before. */
export function fetchFlow(id: string): Promise<FlowView> {
  return get<FlowView>(`/api/flow?id=${encodeURIComponent(id)}`);
}

/**
 * A pasted error, matched to files and walked back to the doors.
 *
 * The paste never leaves this machine: the server is on
 * loopback and nothing in this path calls out.
 */
export function traceError(trace: string): Promise<ErrorTraceResult> {
  return post<ErrorTraceResult>('/api/trace', { trace });
}

/**
 * The example stack shown in the empty paste box, built from this project's own files.
 *
 * Null when the atlas has no function it could print a frame for, which the box handles
 * by showing a shape that names nothing.
 */
export function fetchTraceExample(): Promise<ExampleTrace | null> {
  return get<ExampleTrace | null>('/api/trace/example');
}

/** Sends a small JSON request to the local server. */
async function post<T>(path: string, body: object): Promise<T> {
  const url = currentScope ? `${path}?scope=${encodeURIComponent(currentScope)}` : path;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `Request failed: ${res.status}`);
  }
  return (await res.json()) as T;
}

/**
 * The closing paragraph about a traced error — the one generated thing in this feature.
 *
 * Posts the paste again rather than the computed path: the server works the path out
 * itself, so what the model is shown is what the compiler found.
 */
export function explainTrace(trace: string): Promise<ErrorWords> {
  return post<ErrorWords>('/api/trace/explain', { trace });
}

/** Where to start when the paste had no frames in it — real nodes, chosen from a search. */
export function suggestStart(description: string): Promise<StartingPoints> {
  return post<StartingPoints>('/api/trace/start', { trace: description });
}

/** The code behind one walkthrough step, read from disk when the step is reached. */
export function fetchSource(id: string): Promise<SourceSlice> {
  return get<SourceSlice>(`/api/source?id=${encodeURIComponent(id)}`);
}

export function fetchLevel(id?: string): Promise<LevelView> {
  return get<LevelView>(id ? `/api/level?id=${encodeURIComponent(id)}` : '/api/level');
}

export function fetchNode(id: string): Promise<NodeView> {
  return get<NodeView>(`/api/node?id=${encodeURIComponent(id)}`);
}

export function fetchAiStatus(): Promise<AiStatus> {
  return get<AiStatus>('/api/ai');
}

/**
 * Generates a description for one thing, on demand. Slow by web standards — it may
 * start an agent CLI — so callers show a pending state rather than a spinner blocking
 * the panel.
 */
export function explainNode(id: string): Promise<ExplainResult> {
  return get<ExplainResult>(`/api/explain?id=${encodeURIComponent(id)}`);
}

export async function search(query: string): Promise<AtlasNode[]> {
  const { results } = await get<{ results: AtlasNode[] }>(`/api/search?q=${encodeURIComponent(query)}`);
  return results;
}

/**
 * Listens for "the code changed" while `--watch` is running.
 *
 * EventSource reconnects on its own, so restarting the CLI reconnects the page without
 * anyone reloading it. When nothing is watching, the stream simply stays quiet.
 */
export function onAtlasUpdated(handler: () => void): () => void {
  const source = new EventSource('/api/events');
  source.addEventListener('atlas', handler);
  return () => source.close();
}
