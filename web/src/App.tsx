/**
 * @fileoverview Opens on the Report and takes the reader from a finding to the right
 * place in the Map. Also keeps the existing views and their shared links available.
 *
 * The canvas receives one level at a time, with connections between things on that
 * level rolled up into single arrows.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  BackgroundVariant,
  Controls,
  MarkerType,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type Node,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
  fetchAiStatus,
  fetchBoundaries,
  fetchInsights,
  fetchLevel,
  fetchNode,
  fetchOverview,
  fetchReport,
  fetchScopes,
  fetchTours,
  fetchTourFor,
  fetchTypes,
  onAtlasUpdated,
  setScope,
} from './api';
import { layoutLevel, layoutOutsideWorld, MEMBRANE_ID, sizeOf, type Positioned } from './layout';
import {
  arrowStyle,
  budgetEdges,
  edgeLabel,
  filterLevel,
  LABEL_EVERYTHING_BELOW,
  type ShownLevel,
} from './mapview';
import type {
  AtlasNode,
  BoundaryView,
  EdgeKind,
  InsightsView,
  LevelView,
  NodeView,
  OverviewView,
  Report,
  ScopeInfo,
  Tour,
  TypeView,
} from './types';
import { AtlasNodeCard, MembraneNode } from './components/AtlasNodeCard';
import { BoundaryScreen } from './components/BoundaryScreen';
import { DetailPanel } from './components/DetailPanel';
import { FolderTree } from './components/FolderTree';
import { InsightsScreen } from './components/InsightsScreen';
import { MapKey } from './components/MapKey';
import { ChangesScreen, OverviewScreen } from './components/OverviewScreen';
import { ReportScreen } from './components/ReportScreen';
import { SearchPalette } from './components/SearchPalette';
import { TraceScreen } from './components/TraceScreen';
import { TypeScreen } from './components/TypeScreen';
import { ResumeOffer, Walkthrough } from './components/Walkthrough';
import { atlasKey, forgetTour, recallTour, rememberTour, type ResumePoint } from './resume';

const nodeTypes = { atlas: AtlasNodeCard, membrane: MembraneNode };

const MAP_VIEWS = ['boundaries', 'map', 'trace'] as const;
type MapView = typeof MAP_VIEWS[number];
type ViewName = MapView | 'report' | 'changes' | 'overview' | 'types' | 'insights';

/**
 * The top tabs are Report · Map · Changes (synthesis §4). The views a first-time reader
 * doesn't need stay one click away under More, so shared links and habits keep working.
 * Within the Map, the app picture, Files and Trace are linked from the strip under the tabs.
 */
const MORE_LINKS = [
  { view: 'overview', label: 'Overview and guided tours' },
  { view: 'insights', label: 'Security' },
  { view: 'types', label: 'Data model' },
] as const;

function isMapView(view: ViewName): view is MapView {
  return MAP_VIEWS.some((name) => view === name);
}

/**
 * The question each view exists to answer, stated on screen.
 *
 * Two of these views are a canvas of boxes joined by lines, which made them read as
 * variations on one picture rather than as different questions. A label alone did not
 * fix that — "Map" and "Data model" only mean something once you already know what
 * they contain — so every view now says its question in the same place, in the reader's
 * words rather than ours.
 *
 * The Map and the Data model needed more than that (#95). Both old sentences described
 * *structure*, which is true of both and therefore tells nobody which tab their question
 * belongs to. The distinction that does is sharper: **the Map is the code you change;
 * the Data model is the data you keep.** One is files you would open; the other is the
 * records that are still there after the process exits.
 */
const LEDES: Record<Exclude<ViewName, 'report' | 'changes'>, string> = {
  boundaries: 'What gets into your app, and where it ends up.',
  overview: 'What this app is, and where to start reading.',
  map: 'Who can get in, and where your data goes.',
  trace: 'Pick a way in, and follow where it can get to and where it leaves your app.',
  types: 'The data your app keeps — the shapes and tables that outlive a single run.',
  insights: 'Who can get in, where your data goes, and what you rely on.',
};

/**
 * The screen next door, named where the confusion happens.
 *
 * A lede that names the other screen does more work than another paragraph about this
 * one, because the reader's problem is never "what is on this screen" — they can see
 * that — it is "which of these two did I want".
 */
const NEIGHBOURS: Partial<Record<ViewName, { lead: string; view: ViewName; name: string }>> = {
  types: { lead: 'For the files that read and write them, see the', view: 'map', name: 'Map' },
  // Boundaries counts the ways in; Trace follows one of them. Somebody looking at 45
  // doors and wanting to know what one of them does has landed one screen short.
  boundaries: { lead: 'To follow one of these ways in through the code, see', view: 'trace', name: 'Trace' },
  trace: { lead: 'For everything that gets in and where it all ends up, see', view: 'boundaries', name: 'Boundaries' },
};

/** Opens the App Atlas browser at the Report or at the place named by a shared link. */
export function App() {
  return (
    <ReactFlowProvider>
      <AtlasApp />
    </ReactFlowProvider>
  );
}

function AtlasApp() {
  const initial = useMemo(readHash, []);
  const [view, setView] = useState<ViewName>(initial.view);
  const [traceDoorId, setTraceDoorId] = useState(initial.doorId);
  const [report, setReport] = useState<Report | null>(null);
  const [reportError, setReportError] = useState(false);
  const moreMenu = useRef<HTMLDetailsElement>(null);
  const mapTab = useRef<HTMLButtonElement>(null);
  const page = useRef<HTMLElement>(null);
  const activeScope = useRef('');
  const [overview, setOverview] = useState<OverviewView | null>(null);
  const [boundaries, setBoundaries] = useState<BoundaryView | null>(null);
  const [insights, setInsights] = useState<InsightsView | null>(null);
  const [types, setTypes] = useState<TypeView | null>(null);
  const [tours, setTours] = useState<Tour[]>([]);
  /** Walkthroughs fetched because the reader opened the thing they explain. */
  const [fetchedTours, setFetchedTours] = useState<Tour[]>([]);
  const [panelTourId, setPanelTourId] = useState<string | null>(null);
  const [tourId, setTourId] = useState<string | null>(null);
  const [stepIndex, setStepIndex] = useState(0);
  const [levelId, setLevelId] = useState<string | null>(initial.levelId);
  const [level, setLevel] = useState<LevelView | null>(null);
  /** The level after the zone filter — what is actually on the canvas. */
  const [shown, setShown] = useState<ShownLevel | null>(null);
  const [positions, setPositions] = useState<Map<string, Positioned>>(new Map());
  const [filesMode, setFilesMode] = useState(Boolean(initial.levelId));
  const [showAllFiles, setShowAllFiles] = useState(false);
  const [filePage, setFilePage] = useState<number | null>(null);
  const [focusFileId, setFocusFileId] = useState<string | null>(null);
  const [focusNodeId, setFocusNodeId] = useState(initial.focusNodeId ?? null);
  const [showAllArrows, setShowAllArrows] = useState(false);
  const [treeOpen, setTreeOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<NodeView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [aiEnabled, setAiEnabled] = useState(false);
  const [revision, setRevision] = useState(0);
  const [justUpdated, setJustUpdated] = useState(false);
  const [scopes, setScopes] = useState<ScopeInfo[]>([]);
  const [scopeId, setScopeId] = useState('');
  const { fitView } = useReactFlow();

  // The URL bar is an input too: pasting a different #view, or the browser's own
  // back/forward, should move the atlas without needing a reload. Our own writes
  // use replaceState, which never fires this event, so there is no loop to guard.
  useEffect(() => {
    const onHashChange = () => {
      const next = readHash();
      setView(next.view);
      setFilesMode(Boolean(next.levelId));
      setLevelId(next.levelId);
      setFilePage(null);
      setFocusFileId(null);
      setFocusNodeId(next.focusNodeId ?? null);
      setTraceDoorId(next.doorId);
      setSelectedId(null);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [overview?.rootId]);

  useEffect(() => {
    if (page.current) page.current.scrollTop = 0;
  }, [view]);

  // --- which apps there are, in a monorepo ---
  // Asked once, before anything else, because every other request is about one of them.
  useEffect(() => {
    fetchScopes()
      .then((list) => {
        setScopes(list);
        // The server already defaults to the first app, so naming it here costs no
        // extra request — it just stops the switcher showing one app while the page
        // is quietly displaying it under a different name.
        if (list.length > 0) {
          activeScope.current = list[0].id;
          setScope(list[0].id);
          setScopeId(list[0].id);
          // Open on the app that needs looking at. Landing on the first app's "No
          // problems found" while another app has the only problem hides the one thing
          // the reader came for.
          const needsLook = [...list].sort((a, b) => (b.problems ?? 0) - (a.problems ?? 0))[0];
          if ((needsLook.problems ?? 0) > 0 && needsLook.id !== list[0].id) chooseScope(needsLook.id);
        }
      })
      .catch(() => setScopes([]));
  }, []);

  /**
   * Switching app is closer to opening a different project than to changing a filter,
   * so everything loaded for the last one is dropped and the map starts at its top
   * level again. Keeping the old breadcrumb would point at folders that do not exist.
   */
  const chooseScope = useCallback((id: string) => {
    activeScope.current = id;
    setScope(id);
    setScopeId(id);
    setReport(null);
    setReportError(false);
    setError(null);
    setTraceDoorId(null);
    setOverview(null);
    setBoundaries(null);
    setInsights(null);
    setTypes(null);
    setLevel(null);
    setLevelId(null);
    setFocusNodeId(null);
    setFocusFileId(null);
    setFilePage(null);
    setSelectedId(null);
    setTourId(null);
    setLoading(true);
    setRevision((n) => n + 1);
  }, []);

  // The first screen only waits on the Report, never on the map or walkthroughs.
  useEffect(() => {
    if (view !== 'report') return;
    let current = true;
    setReportError(false);
    fetchReport()
      .then((next) => {
        if (current) setReport((previous) => previous && previous.generatedAt > next.generatedAt ? previous : next);
      })
      .catch(() => { if (current) setReportError(true); });
    return () => { current = false; };
  }, [view, revision, scopeId]);

  // --- load the atlas ---
  useEffect(() => {
    let current = true;
    Promise.all([fetchOverview(), fetchBoundaries()])
      .then(([overviewData, boundaryData]) => {
        if (!current) return;
        setOverview(overviewData);
        setBoundaries(boundaryData);
        setLevelId((id) => id ?? overviewData.rootId);
        setLoading(false);
      })
      .catch((err: Error) => {
        if (!current) return;
        setError(err.message);
        setLoading(false);
      });

    // Whether explain-on-click is offered at all. A failure here just means no button.
    fetchAiStatus()
      .then((status) => setAiEnabled(status.enabled))
      .catch(() => setAiEnabled(false));

    // Tours are pure graph traversal — no model, no cost — so they load with everything
    // else and the offer to walk someone through the app is there from the first screen.
    fetchTours()
      .then((next) => { if (current) setTours(next); })
      .catch(() => { if (current) setTours([]); });
    return () => { current = false; };
  }, [revision]);

  // --- follow the code while --watch is running ---
  // Everything already loaded is thrown away rather than merged: the atlas on the
  // server is the truth, and a half-refreshed screen is worse than a second of
  // loading. The view someone is on, and where they had drilled to, are kept.
  useEffect(
    () =>
      onAtlasUpdated(() => {
        setInsights(null);
        setTypes(null);
        setRevision((n) => n + 1);
        setJustUpdated(true);
      }),
    [],
  );

  useEffect(() => {
    if (!justUpdated) return;
    const timer = window.setTimeout(() => setJustUpdated(false), 2600);
    return () => window.clearTimeout(timer);
  }, [justUpdated]);

  // Security facts and the shape of the data are only needed once someone asks.
  useEffect(() => {
    if (view !== 'insights' || insights) return;
    fetchInsights()
      .then(setInsights)
      .catch((err: Error) => setError(err.message));
  }, [view, insights]);

  useEffect(() => {
    if (view !== 'types' || types) return;
    fetchTypes()
      .then(setTypes)
      .catch((err: Error) => setError(err.message));
  }, [view, types]);

  // --- load the current level ---
  useEffect(() => {
    if (view !== 'map' || !filesMode || (!levelId && !overview)) return;
    let cancelled = false;
    setLoading(true);
    fetchLevel(levelId ?? overview?.rootId)
      .then((data) => {
        if (!cancelled) setLevel(data);
      })
      .catch((err: Error) => {
        if (cancelled) return;
        // A hash pointing at a level that no longer exists shouldn't be fatal.
        if (overview && levelId !== overview.rootId) {
          setLevelId(overview.rootId);
          return;
        }
        setError(err.message);
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [view, filesMode, levelId, overview, revision]);

  // --- filter it, then lay out what is left ---
  // Separate from the fetch because the filter changes without the level doing so, and
  // elk has to run again when it does: the Files toggle removes boxes, and the arrows
  // that ended in them go too. What is drawn and where it sits are set together, so the
  // canvas can never be handed a node list its positions do not cover.
  useEffect(() => {
    if (view !== 'map' || !filesMode || !level || level.levelId !== (levelId ?? overview?.rootId)) return;
    let cancelled = false;
    const next = filterLevel(level, showAllFiles || Boolean(tourId), filePage, focusFileId);
    setLoading(true);
    layoutLevel(next.nodes, next.edges)
      .then((laid) => {
        if (cancelled) return;
        setShown(next);
        setPositions(layoutOutsideWorld(laid, next.outside));
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [view, filesMode, level, levelId, overview?.rootId, showAllFiles, tourId, filePage, focusFileId]);

  // --- load detail for the selection ---
  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    fetchNode(selectedId)
      .then((data) => {
        if (!cancelled) setDetail(data);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [selectedId, revision]);

  // --- and the walkthrough for it, if there is one ---
  // Asked per selection rather than shipped with the rest: a repo with 760 doors has
  // 760 walkthroughs, and the reader wants the one they just opened.
  useEffect(() => {
    if (!selectedId) {
      setPanelTourId(null);
      return;
    }
    let cancelled = false;
    fetchTourFor(selectedId)
      .then((found) => {
        if (cancelled) return;
        setPanelTourId(found?.id ?? null);
        if (found) setFetchedTours((existing) => (existing.some((one) => one.id === found.id) ? existing : [...existing, found]));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [selectedId, revision]);

  // --- frame each level as soon as it is laid out ---
  // Lives below the walkthrough state because it frames the current step when there is
  // one. See the effect itself, further down.

  const go = useCallback((next: ViewName) => {
    setView(next);
    setTraceDoorId(null);
    if (next === 'report' || next === 'changes') setSelectedId(null);
    if (moreMenu.current) moreMenu.current.open = false;
    if (next === 'map') {
      setFilesMode(false);
      setFocusNodeId(null);
      setSelectedId(null);
    }
    writeHash(next, null);
  }, []);

  const drill = useCallback(
    (id: string) => {
      setLevelId(id);
      setFilesMode(true);
      setFilePage(null);
      setFocusFileId(null);
      setSelectedId(null);
      setView('map');
      writeHash('map', id);
    },
    [],
  );

  const goUp = useCallback(() => {
    const crumbs = level?.breadcrumb ?? [];
    const parent = crumbs[crumbs.length - 2];
    if (parent) drill(parent.id);
  }, [level, drill]);

  /** Select without moving: what the boundary and security screens want. */
  const select = useCallback((id: string) => {
    if (id) setSelectedId(id);
  }, []);

  /**
   * The same shape, seen on the other screen made of boxes and lines.
   *
   * The pair is what confused the reader in #95, and the cure is being able to follow
   * the link rather than being told about it: a type on the Map is a card on the Data
   * model, and the file that declares it is a box back on the Map.
   */
  const showInDataModel = useCallback((id: string) => {
    setView('types');
    setSelectedId(id);
    writeHash('types', null);
  }, []);

  // --- guided tours (SPEC.md 6.4) ---

  // The five offered on the overview, plus every one fetched because somebody opened
  // the thing it explains. A tour fetched that way has to stay in the list: losing it
  // when the selection changes would end the walk the reader is in the middle of.
  const everyTour = useMemo(() => {
    const byId = new Map(tours.map((one) => [one.id, one]));
    for (const one of fetchedTours) if (!byId.has(one.id)) byId.set(one.id, one);
    return byId;
  }, [tours, fetchedTours]);

  const tour = useMemo(() => (tourId ? (everyTour.get(tourId) ?? null) : null), [everyTour, tourId]);
  const step = tour?.steps[stepIndex] ?? null;

  /** Put the map where the current step is talking about. */
  const showStep = useCallback(
    (target: Tour, next: number) => {
      const at = target.steps[next];
      if (!at) return;
      setView('map');
      setFilesMode(true);
      setFilePage(null);
      setFocusFileId(at.focusIds[0] ?? null);
      if (at.levelId) setLevelId(at.levelId);
      // The panel would cover the drawer and answer a question nobody asked yet.
      setSelectedId(null);
      writeHash('map', at.levelId ?? null);
    },
    [],
  );

  const startTour = useCallback(
    (id: string) => {
      const target = everyTour.get(id);
      if (!target) return;
      setTourId(id);
      setStepIndex(0);
      showStep(target, 0);
    },
    [everyTour, showStep],
  );

  const goToStep = useCallback(
    (next: number) => {
      if (!tour || next < 0 || next >= tour.steps.length) return;
      setStepIndex(next);
      showStep(tour, next);
    },
    [tour, showStep],
  );

  // --- picking a walkthrough back up after a reload (#212) ---

  /**
   * Which atlas the stored place belongs to. Null until the overview lands, which is
   * what keeps the read below from happening against a key that names the wrong app.
   */
  const resumeKey = useMemo(
    () => (overview ? atlasKey(overview.meta.root, scopeId) : null),
    [overview, scopeId],
  );

  /** What was stored last time, before anything this session overwrites it. */
  const [stored, setStored] = useState<ResumePoint | null>(null);
  useEffect(() => {
    setStored(resumeKey ? recallTour(resumeKey) : null);
  }, [resumeKey]);

  useEffect(() => {
    if (!resumeKey || !tour || !step) return;
    rememberTour(resumeKey, { tourId: tour.id, stepId: step.id });
  }, [resumeKey, tour, step]);

  /**
   * Ending a tour is ending it. Closing the drawer at step four and coming back to an
   * offer to return to step four would make the X mean "hide this for now", which is
   * not what it looks like and not what it did before any of this existed.
   */
  const endTour = useCallback(() => {
    setTourId(null);
    setStored(null);
    if (resumeKey) forgetTour(resumeKey);
  }, [resumeKey]);

  /**
   * The stored place resolved against the tours this atlas actually has — which is
   * where it fails closed. The atlas is re-analyzed between visits, so a tour can
   * vanish and a step inside one can too, and a stored id that no longer matches
   * anything produces no offer rather than a guess at what it used to mean.
   */
  const resumable = useMemo(() => {
    if (!stored || tourId) return null;
    const target = everyTour.get(stored.tourId);
    if (!target) return null;
    const index = target.steps.findIndex((one) => one.id === stored.stepId);
    return index === -1 ? null : { tour: target, index };
  }, [stored, tourId, everyTour]);

  const resumeTour = useCallback(() => {
    if (!resumable) return;
    setTourId(resumable.tour.id);
    setStepIndex(resumable.index);
    showStep(resumable.tour, resumable.index);
  }, [resumable, showStep]);

  const dismissResume = useCallback(() => {
    setStored(null);
    if (resumeKey) forgetTour(resumeKey);
  }, [resumeKey]);

  /** Everything the current step wants lit. Overrides the click-neighbours highlight. */
  const tourFocus = useMemo(() => (step ? new Set(step.focusIds) : null), [step]);

  // How much room the drawer is taking, watched rather than assumed: it grows with the
  // length of the step and with any wrap at a narrow width, and a stale number here
  // means the map hands back the wrong strip.
  const [drawerHeight, setDrawerHeight] = useState(0);
  useEffect(() => {
    if (!tour) {
      setDrawerHeight(0);
      return;
    }
    const drawer = document.querySelector('.walkthrough');
    if (!drawer) return;
    const watch = new ResizeObserver(() => {
      setDrawerHeight(Math.round(drawer.getBoundingClientRect().height) + DRAWER_GAP);
    });
    watch.observe(drawer);
    return () => watch.disconnect();
  }, [tour]);

  // --- frame the level, or the step's subject, as soon as it is laid out ---
  // Not gated on React Flow's own "nodes measured" signal: these nodes carry explicit
  // width/height from elk, and React Flow never reports pre-sized nodes as measured,
  // so that signal simply never fires. Our own state is the reliable one — positions
  // arrive together with the level. The first call runs a frame after the nodes
  // render; the delayed one covers React Flow syncing its store just after that.
  //
  // Mid-walkthrough the frame is the step's own subject rather than the whole level,
  // and it is fitted into the room the drawer leaves. Framing the level instead left
  // the step's lit card underneath the drawer often enough to measure — the words were
  // covering the very thing they pointed at.
  useEffect(() => {
    if (view !== 'map' || !filesMode || !shown || positions.size === 0) return;
    const lit = step ? step.focusIds.filter((id) => positions.has(id)) : [];
    const frameIt = (duration?: number) =>
      void fitView({
        ...(lit.length ? { nodes: lit.map((id) => ({ id })) } : {}),
        padding: 0.2,
        maxZoom: 1,
        duration,
      });
    const frame = requestAnimationFrame(() => frameIt());
    const timer = window.setTimeout(() => frameIt(250), 150);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [view, filesMode, shown, positions, fitView, step, drawerHeight]);

  /** Bring a node into view on the map, changing level first if it lives elsewhere. */
  const reveal = useCallback(
    async (id: string, fromReport = false) => {
      const askedScope = activeScope.current;
      try {
        const data = await fetchNode(id);
        if (askedScope !== activeScope.current) return;
        const parent = data.breadcrumb[data.breadcrumb.length - 2];
        setView('map');
        const { kind, meta } = data.node;
        if (kind === 'endpoint' || kind === 'service' || kind === 'store' || (kind === 'type' && meta.typeKind === 'table')) {
          setFilesMode(false);
          setFocusNodeId(id);
          setSelectedId(null);
          window.history.replaceState(null, '', '#map/focus/' + encodeURIComponent(id));
        } else {
          setFilesMode(true);
          setFilePage(null);
          setFocusFileId(id);
          setLevelId(parent?.id ?? id);
          writeHash('map', parent?.id ?? id);
          setSelectedId(id);
        }
        if (fromReport) mapTab.current?.focus();
      } catch (err) {
        if (fromReport) throw err;
        /* the node may have vanished between analyses */
      }
    },
    [],
  );

  // --- keyboard ---
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setSearchOpen(true);
        return;
      }
      if (event.key === 'Escape') {
        if (searchOpen) setSearchOpen(false);
        else if (selectedId) setSelectedId(null);
        // Ending the tour is the last thing Escape does, so a detour mid-tour costs
        // one press and not the whole walkthrough. It ends it for good, the same as
        // the X — an offer to resume what somebody just escaped from would be the
        // walkthrough refusing to take no for an answer.
        else if (tourId) endTour();
        return;
      }
      const typing = (event.target as HTMLElement | null)?.tagName === 'INPUT';
      if (!typing && filesMode && view === 'map' && (event.key === 'Backspace' || (event.altKey && event.key === 'ArrowLeft'))) {
        event.preventDefault();
        goUp();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [endTour, filesMode, goUp, searchOpen, selectedId, tourId, view]);

  /** The selection plus everything one hop away from it. */
  const neighborIds = useMemo(() => {
    if (!shown || !selectedId) return null;
    const ids = new Set<string>([selectedId]);
    for (const edge of shown.edges) {
      if (edge.fromId === selectedId) ids.add(edge.toId);
      if (edge.toId === selectedId) ids.add(edge.fromId);
    }
    return ids;
  }, [shown, selectedId]);

  // A click during a tour wins: following your own thread is the point of being
  // allowed to detour, and "Show me again" puts the step's highlight back.
  const litIds = neighborIds ?? tourFocus;

  const rfNodes: Node[] = useMemo(() => {
    if (!shown) return [];
    const cards: Node[] = shown.nodes.map((node) => {
      const placed = positions.get(node.id);
      const fallback = sizeOf(node);
      return {
        id: node.id,
        type: 'atlas',
        position: { x: placed?.x ?? 0, y: placed?.y ?? 0 },
        data: {
          node,
          dim: litIds ? !litIds.has(node.id) : false,
          focus: node.id === selectedId,
          onDrill: drill,
        },
        selected: node.id === selectedId,
        // elk already sized every card, so tell React Flow the dimensions instead of
        // letting it measure: no hidden-until-measured flash, and edges can route
        // on the first frame.
        width: placed?.width ?? fallback.width,
        height: placed?.height ?? fallback.height,
      } satisfies Node;
    });

    // The outside world: a dashed membrane past the rightmost card, then a ghost
    // card per store/service/endpoint this level talks to. Ghosts keep their real
    // atlas ids, so clicking one opens the same detail panel as the real thing.
    const membrane = positions.get(MEMBRANE_ID);
    if (shown.outside.length > 0 && membrane) {
      cards.push({
        id: MEMBRANE_ID,
        type: 'membrane',
        position: { x: membrane.x, y: membrane.y },
        data: {},
        width: membrane.width,
        height: membrane.height,
        selectable: false,
        draggable: false,
        focusable: false,
      } satisfies Node);

      for (const neighbor of shown.outside) {
        const placed = positions.get(neighbor.node.id);
        if (!placed) continue;
        cards.push({
          id: neighbor.node.id,
          type: 'atlas',
          position: { x: placed.x, y: placed.y },
          data: {
            node: { ...neighbor.node, mapMark: neighbor.mapMark, childCount: 0, drillable: false, outsideIn: 0, outsideOut: 0, preview: [] },
            dim: litIds ? !litIds.has(neighbor.node.id) : false,
            focus: neighbor.node.id === selectedId,
            ghost: true,
            onDrill: drill,
          },
          selected: neighbor.node.id === selectedId,
          width: placed.width,
          height: placed.height,
        } satisfies Node);
      }
    }
    return cards;
  }, [shown, positions, litIds, selectedId, drill]);

  /** The arrows the budget lets through — every one of them when there are few. */
  const arrows = useMemo(
    () => (shown ? budgetEdges(shown.edges, selectedId, showAllArrows) : []),
    [shown, selectedId, showAllArrows],
  );

  const rfEdges: Edge[] = useMemo(() => {
    if (!shown) return [];
    // A level small enough to read gets every label without being asked. Above that they
    // arrive on click, because a hundred of them is not a legible picture either.
    const labelAll = arrows.length <= LABEL_EVERYTHING_BELOW;

    /** One arrow, styled and pointed by what it actually stands for (#90). */
    const draw = (
      id: string,
      fromId: string,
      toId: string,
      weight: number,
      kinds: EdgeKind[] | undefined,
      lit: boolean,
      dashed: boolean,
    ): Edge => {
      const arrow = arrowStyle(kinds);
      const colour = lit ? arrow.strokeLit : arrow.stroke;
      const opacity = selectedId ? (lit ? 0.95 : 0.06) : dashed ? 0.45 : 0.32;
      const width = Math.min(5, 1 + Math.log2(weight + 1));
      const head = { type: MarkerType.ArrowClosed, width: 14, height: 14, color: colour };
      return {
        id,
        source: fromId,
        target: toId,
        label: lit || labelAll ? edgeLabel(kinds, weight) : undefined,
        labelBgStyle: { fill: 'var(--bg)' },
        labelStyle: { fontSize: 11, fill: 'var(--ink-soft)' },
        style: {
          stroke: colour,
          strokeWidth: lit ? Math.max(1.6, width) : width,
          ...(dashed ? { strokeDasharray: '7 5' } : {}),
          opacity,
        },
        // The head sits at the end the data arrives at, which for a read is the code.
        // React Flow's marker is defined `auto-start-reverse`, so a start marker points
        // back down the line rather than along it.
        ...(arrow.head === 'start' || arrow.head === 'both' ? { markerStart: head } : {}),
        ...(arrow.head === 'end' || arrow.head === 'both' ? { markerEnd: head } : {}),
      } satisfies Edge;
    };

    const drawn: Edge[] = arrows.map((edge) =>
      draw(
        edge.id,
        edge.fromId,
        edge.toId,
        edge.weight,
        edge.kinds,
        selectedId === edge.fromId || selectedId === edge.toId,
        false,
      ),
    );

    // Flows across the membrane. Dashed where the internal edges are solid: the
    // difference between "these two files talk" and "this one leaves the building".
    for (const neighbor of shown.outside) {
      for (const flow of neighbor.flows) {
        drawn.push(
          draw(
            `membrane:${flow.out ? 'out' : 'in'}:${flow.insideId}->${neighbor.node.id}`,
            flow.out ? flow.insideId : neighbor.node.id,
            flow.out ? neighbor.node.id : flow.insideId,
            flow.weight,
            flow.kinds,
            selectedId === flow.insideId || selectedId === neighbor.node.id,
            true,
          ),
        );
      }
    }
    return drawn;
  }, [shown, arrows, selectedId]);

  if (error && view !== 'report') {
    return (
      <div className="fatal">
        <h1>App Atlas couldn't load the map</h1>
        <p>{error}</p>
        <p className="muted">Is the analyzer still running? Try reloading in a moment.</p>
      </div>
    );
  }

  const crumbs = level?.breadcrumb ?? [];
  const mapView = isMapView(view);
  const neighbour = NEIGHBOURS[view];
  const inFiles = view === 'map' && filesMode;
  const inPicture = view === 'boundaries' || (view === 'map' && !filesMode);

  // The app picture opens its own evidence in place, and the Report and Changes are
  // pages to read. Files only needs the side panel while a reader is looking at a card.
  const reading = view === 'report' || view === 'changes';
  const showPanel = !reading && !inPicture && (inFiles ? detail?.node.id === selectedId : Boolean(detail) || view !== 'overview');

  return (
    <div className={`app atlas-shell${showPanel ? '' : ' is-wide'}${reading ? ' atlas-reading' : ''}${inFiles ? ' map-files-mode' : ''}`}>
      <header className="topbar">
        <span className="brand">
          {/* A compass point, not a sparkle: the mark of a map, drawn in route-red. */}
          <span className="brand-mark" aria-hidden="true">⌖</span>
          App Atlas
        </span>
        <nav className="tabs" aria-label="Views">
          <button className={`tab${view === 'report' ? ' is-current' : ''}`} aria-current={view === 'report' ? 'page' : undefined} onClick={() => go('report')}>Report</button>
          <button ref={mapTab} className={`tab${mapView ? ' is-current' : ''}`} aria-current={mapView ? 'page' : undefined} onClick={() => go('map')}>Map</button>
          <button className={`tab${view === 'changes' ? ' is-current' : ''}`} aria-current={view === 'changes' ? 'page' : undefined} onClick={() => go('changes')}>Changes</button>
        </nav>
        <details className="atlas-more" ref={moreMenu}
          onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false; }}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            event.currentTarget.open = false;
            event.currentTarget.querySelector('summary')?.focus();
          }}>
          <summary>More</summary>
          <div className="atlas-more-links">
            {MORE_LINKS.map((link) => (
              <button key={link.view} aria-current={link.view === view ? 'page' : undefined} onClick={() => go(link.view)}>
                {link.label}
              </button>
            ))}
          </div>
        </details>

        {scopes.length > 1 ? (
          <label className="scope-picker">
            <span className="scope-label">App</span>
            <select
              value={scopeId}
              onChange={(event) => chooseScope(event.target.value)}
              aria-label="Which app in this workspace"
            >
              {scopes.map((scope) => (
                <option key={scope.id} value={scope.id}>
                  {scope.name}
                  {scope.kind === 'library' ? ' (shared)' : ''}
                  {scope.problems ? ` · ${scope.problems} ${scope.problems === 1 ? 'problem' : 'problems'}` : ''}
                </option>
              ))}
            </select>
          </label>
        ) : null}

        <span className="topbar-title">{view === 'report' ? '' : overview?.meta.name ?? ''}</span>

        <div className="topbar-right">
          {justUpdated ? <span className="live-badge">code changed · updated</span> : null}
          {/* The count describes the canvas, so it moves with the filter and says it is
              moving. A number that stayed at 238 while 6 boxes were held back would be
              the one thing #91 said was not available: silently disagreeing with the
              picture beside it. */}
          {inFiles && level && shown ? (
            <span className="topbar-count">
              {shown.hiddenTotal > 0 ? `${shown.hiddenTotal} hidden · ` : ''}
              {shown.visibleCount} across this level{level.truncated ? ' (first 400)' : ''}
            </span>
          ) : null}
          <button className="btn-ghost" onClick={() => setSearchOpen(true)}>
            Search <kbd>Ctrl</kbd>
            <kbd>K</kbd>
          </button>
        </div>
      </header>

      {!reading ? (
        <div className="view-lede">
          {mapView ? (
            <nav className="atlas-map-links" aria-label="Map views">
              <button aria-current={inPicture ? 'page' : undefined} onClick={() => go('map')}>App map</button>
              <button aria-current={inFiles ? 'page' : undefined} onClick={() => { if (overview) drill(overview.rootId); }}>Files</button>
              <button aria-current={view === 'trace' ? 'page' : undefined} onClick={() => go('trace')}>Trace</button>
            </nav>
          ) : null}
          {LEDES[view]}
          {neighbour ? (
            <span className="lede-neighbour">
              {' '}{neighbour.lead}{' '}
              <button className="lede-link" onClick={() => go(neighbour.view)}>{neighbour.name}</button>.
            </span>
          ) : null}
        </div>
      ) : null}

      {/* While a walkthrough runs the map gives up the strip the drawer sits on, rather
          than lying underneath it. React Flow centres what it frames inside its own
          container, so as long as the container reached under the drawer, a step's lit
          card could be framed perfectly and still be invisible. Shortening the
          container is the version of that fix that cannot drift: what the map can use
          and what the reader can see become the same rectangle. */}
      <main ref={page}
        className={inFiles ? 'canvas' : 'canvas canvas-page'}
        style={tour && inFiles ? { paddingBottom: drawerHeight } : undefined}
      >
        {view === 'report' ? (
          report ? (
            <>
              {reportError ? <p className="report-load-error" role="alert">App Atlas couldn’t refresh this check. The previous check is shown below.</p> : null}
              <ReportScreen key={scopeId} report={report} noDoors={overview?.meta.stats.endpoints === 0}
                onReport={(next) => { if (activeScope.current === scopeId) setReport(next); }}
                onShow={(id) => reveal(id, true)} />
            </>
          ) : <div className="loading" role="status">{reportError ? 'App Atlas couldn’t load the report. Try reloading the page.' : 'Reading your check…'}</div>
        ) : null}

        {view === 'changes' ? (
          overview ? <ChangesScreen view={overview} onReveal={reveal} /> : <div className="loading">Reading what changed…</div>
        ) : null}

        {inPicture ? (
          boundaries ? (
            <BoundaryScreen
              key={scopeId}
              view={boundaries}
              focusNodeId={focusNodeId}
              sourceRoot={overview?.meta.root}
              onOpenFiles={() => { if (overview) drill(overview.rootId); }}
            />
          ) : (
            <div className="loading">Reading the boundaries…</div>
          )
        ) : null}

        {view === 'overview' ? (
          overview ? (
            <OverviewScreen
              view={overview}
              tours={tours}
              onDrill={drill}
              onReveal={reveal}
              onStartTour={startTour}
              onOpenBoundaries={() => go('boundaries')}
            />
          ) : (
            <div className="loading">Reading your app…</div>
          )
        ) : null}

        {view === 'types' ? (
          types ? (
            <TypeScreen view={types} selectedId={selectedId} onSelect={select} />
          ) : (
            <div className="loading">Reading the shape of your data…</div>
          )
        ) : null}

        {view === 'insights' ? (
          insights ? (
            <InsightsScreen insights={insights} onReveal={select} />
          ) : (
            <div className="loading">Checking every door…</div>
          )
        ) : null}

        {view === 'trace' ? <TraceScreen key={`${revision}:${traceDoorId ?? ''}`} initialDoorId={traceDoorId} onReveal={reveal} onSelect={select} selectedId={selectedId} aiEnabled={aiEnabled} /> : null}

        {inFiles ? (
          <>
            {/* The path you drilled, drawn on the map it describes. It used to live in
                the top chrome, where it read as decoration and nobody found it — where
                you are belongs on the picture, not in the corner of the frame. */}
            <div className="map-topline">
              {crumbs.length > 0 ? (
                <nav className="map-crumbs" aria-label="Where you are in the map">
                  {crumbs.map((crumb: AtlasNode, index) => (
                    <span key={crumb.id}>
                      {index > 0 ? <span className="crumb-sep">›</span> : null}
                      <button
                        className={index === crumbs.length - 1 ? 'crumb is-current' : 'crumb'}
                        // The real name, never the generated one: a breadcrumb is an
                        // address, and an address you cannot search for is not one (#94).
                        onClick={() => drill(crumb.id)}
                      >
                        {crumb.name}
                      </button>
                    </span>
                  ))}
                </nav>
              ) : null}

              {/* A member of this line rather than something centred over it. Floating
                  free, it read correctly only while the breadcrumb was short: drilling
                  two folders down drew the crumb across it and "Click to inspect" became
                  "ck to inspect". Sharing the row means flexbox keeps them apart. */}
              <div className="hint">
                Click to inspect · Press › or double-click to look inside · Backspace to go back
              </div>

              <div className="map-files-controls">
                {shown && shown.pages.length > 1 ? (
                  <label className="app-map-mode">
                    Page
                    <select aria-label="Which files to show" value={shown.pageIndex} onChange={(event) => {
                      setSelectedId(null);
                      setFilePage(Number(event.target.value));
                    }}>
                      {shown.pages.map((page, index) => <option key={index} value={index}>{page.label}</option>)}
                    </select>
                  </label>
                ) : null}
                <label className="app-map-mode">
                  <input type="checkbox" checked={showAllFiles} onChange={(event) => {
                    setFilePage(null);
                    setShowAllFiles(event.target.checked);
                  }} />
                  Show all files
                </label>
                <button className="app-map-mode" onClick={() => setTreeOpen((open) => !open)} aria-pressed={treeOpen}>Folders</button>
                <button className="app-map-mode" onClick={() => go('map')}>App map</button>
              </div>
            </div>
            {loading ? <div className="loading">Drawing the map…</div> : null}
            {!loading && shown && shown.nodes.length === 0 ? (
              <div className="loading">
                {shown.hiddenTotal > 0
                  ? `Everything here is hidden by the filter — ${shown.hiddenTotal} ${
                      shown.hiddenTotal === 1 ? 'box' : 'boxes'
                    }.`
                  : 'Nothing inside this one.'}
              </div>
            ) : null}

            {treeOpen && overview ? (
              <FolderTree
                // Keyed on the revision so a watch-mode rebuild reloads the tree
                // instead of leaving folders that no longer exist on screen.
                key={revision}
                rootId={overview.rootId}
                levelId={levelId}
                showAllFiles={showAllFiles}
                onDrill={drill}
                onReveal={reveal}
                onClose={() => setTreeOpen(false)}
              />
            ) : null}

            <ReactFlow
              nodes={rfNodes}
              edges={rfEdges}
              nodeTypes={nodeTypes}
              nodesDraggable={false}
              nodesConnectable={false}
              elementsSelectable
              // In this app a double-click means "go inside", so it must not also zoom —
              // and d3-zoom's own dblclick handler would otherwise swallow the event.
              zoomOnDoubleClick={false}
              proOptions={{ hideAttribution: false }}
              minZoom={0.05}
              maxZoom={2.5}
              onNodeClick={(_, node) => setSelectedId(node.id)}
              onNodeDoubleClick={(_, node) => {
                const data = node.data as { node: { drillable: boolean } };
                if (data.node.drillable) drill(node.id);
              }}
              onPaneClick={() => setSelectedId(null)}
            >
              <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="var(--line-strong)" />
              <Controls showInteractive={false} />
            </ReactFlow>

            <MapKey arrows={{
              shown: arrows.length,
              total: shown?.edges.length ?? 0,
              all: showAllArrows,
              onToggle: () => setShowAllArrows((all) => !all),
            }} />

          </>
        ) : null}

        {/* Anchored inside the canvas, not the window: the drawer belongs to the map it
            is narrating and must never lie across the detail panel. */}
        {tour && inFiles ? (
          <Walkthrough
            tour={tour}
            index={stepIndex}
            onStep={goToStep}
            onShowAgain={() => showStep(tour, stepIndex)}
            onClose={endTour}
          />
        ) : view === 'map' && resumable ? (
          <ResumeOffer
            tour={resumable.tour}
            index={resumable.index}
            onResume={resumeTour}
            onDismiss={dismissResume}
          />
        ) : null}
      </main>

      {showPanel ? (
        <DetailPanel
          detail={detail}
          showAllFiles={showAllFiles}
          overview={overview}
          view={view}
          aiEnabled={aiEnabled}
          tour={panelTourId ? (everyTour.get(panelTourId) ?? null) : null}
          onReveal={reveal}
          onDrill={drill}
          onStartTour={startTour}
          onShowInDataModel={showInDataModel}
          onClose={() => setSelectedId(null)}
        />
      ) : null}

      <SearchPalette open={searchOpen} onClose={() => setSearchOpen(false)} onPick={reveal} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// The URL is the address of a place in the atlas, so links to one keep working.
// ---------------------------------------------------------------------------

/**
 * Keeps old view and folder links working. A bare URL opens the Report.
 * `#map/focus/<id>` opens the app map on one door, table or service (Show me);
 * `#map/<levelId>` addresses a folder or file in Files; `#trace/<id>` opens Trace on one way in.
 */
function readHash(): { view: ViewName; levelId: string | null; focusNodeId?: string; doorId: string | null } {
  const hash = window.location.hash.replace(/^#/, '');
  let raw: string;
  try { raw = decodeURIComponent(hash); } catch { raw = hash; }
  const rest = { levelId: null, doorId: null };
  if (!raw) return { view: 'report', ...rest };
  switch (raw) {
    case 'report': case 'changes': case 'boundaries': case 'overview':
    case 'types': case 'insights': case 'trace': case 'map':
      return { view: raw, ...rest };
  }
  if (raw.startsWith('map/focus/')) return { ...rest, view: 'map', focusNodeId: raw.slice(10) };
  if (raw.startsWith('trace/')) return { ...rest, view: 'trace', doorId: raw.slice(6) };
  // Links made by M1 were a bare id and still mean "show me this on the map".
  return { ...rest, view: 'map', levelId: raw.startsWith('map/') ? raw.slice(4) : raw };
}

function writeHash(view: ViewName, targetId: string | null): void {
  const hash = (view === 'map' || view === 'trace') && targetId ? `${view}/${encodeURIComponent(targetId)}` : view;
  window.history.replaceState(null, '', `#${hash}`);
}

/** Breathing room between the bottom of the map and the top of the drawer. */
const DRAWER_GAP = 12;
