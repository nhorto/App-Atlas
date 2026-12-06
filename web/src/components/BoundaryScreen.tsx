/** @fileoverview Shows who can reach an app, where data goes, and the code behind each card. */
import { useEffect, useRef, useState } from 'react';
import type { DoorAudience, MapCard } from '../../../src/model/map';
import type { BoundaryView, EndpointMeta, NodeView } from '../types';
import { fetchNode } from '../api';
import { MapKey, StateMarks } from './MapKey';
import { DoorTrace } from './TraceScreen';

interface Props {
  view: BoundaryView;
  /** Pass a Report item's nodeId when opening the Map. Changing it opens that item's proof. */
  focusNodeId?: string | null;
  /** A repo path lets each evidence location link directly to the corresponding line. */
  sourceRoot?: string;
  onOpenFiles: () => void;
}

const AUDIENCES: [DoorAudience, string][] = [
  ['anyone', 'Anyone'],
  // Not "Signed-in users": the check may be a shared token or a key, not an account.
  ['signed-in', 'Behind a check'],
  ['machines', 'Other machines'],
  ['unknown', 'Couldn’t tell'],
];
const VISIBLE_CARDS = 8;

/** Draws the app-level Map. Picking a door opens Trace here, and a place opens its source locations. */
export function BoundaryScreen({ view, focusNodeId, sourceRoot, onOpenFiles }: Props) {
  const [selection, setSelection] = useState<string | null | undefined>(undefined);
  const [stepId, setStepId] = useState<string | null>(null);
  const [target, setTarget] = useState<{ id: string; detail: NodeView | null } | null>(null);
  const [step, setStep] = useState<{ id: string; detail: NodeView | null } | null>(null);
  const proof = useRef<HTMLElement>(null);
  const lastCard = useRef<HTMLElement | null>(null);
  const { doors, sources, places, secrets } = view.picture;
  const selectedId = selection === undefined ? focusNodeId : selection;
  const card = [...Object.values(doors).flat(), ...places, ...sources, ...secrets].find((entry) => entry.id === selectedId);

  useEffect(() => {
    setSelection(undefined);
    setStepId(null);
  }, [focusNodeId]);

  useEffect(() => {
    if (!selectedId || card) return;
    let stale = false;
    fetchNode(selectedId)
      .then((detail) => { if (!stale) setTarget({ id: selectedId, detail }); })
      .catch(() => { if (!stale) setTarget({ id: selectedId, detail: null }); });
    return () => { stale = true; };
  }, [selectedId, card, view]);

  useEffect(() => {
    if (!stepId) return;
    let stale = false;
    fetchNode(stepId)
      .then((detail) => { if (!stale) setStep({ id: stepId, detail }); })
      .catch(() => { if (!stale) setStep({ id: stepId, detail: null }); });
    return () => { stale = true; };
  }, [stepId, view]);

  useEffect(() => {
    if (!selectedId) return;
    proof.current?.scrollIntoView({ block: 'start' });
    proof.current?.focus({ preventScroll: true });
  }, [selectedId]);

  const pick = (id: string, button: HTMLElement) => {
    lastCard.current = button;
    setSelection(id);
    setStepId(null);
  };
  const close = () => {
    setSelection(null);
    setStepId(null);
    lastCard.current?.focus();
  };
  const fallback = selectedId && target?.id === selectedId ? target.detail : null;
  const isDoor = card?.kind === 'door' || fallback?.node.kind === 'endpoint';
  const fallbackDoor = fallback?.node.kind === 'endpoint' ? fallback.node.meta as unknown as EndpointMeta : null;
  const stepDetail = step?.id === stepId ? step.detail : null;
  const mark = card ?? fallback?.mapMark;
  const hasDoors = Object.values(doors).some((group) => group.length > 0);
  const readsFirst = view.archetype === 'analysis' || view.archetype === 'pipeline';
  const waysIn = readsFirst || view.archetype === 'library' ? view.captions.inputs : 'Ways in';

  return (
    <div className="atlas-app-map">
      <header className="app-map-toolbar">
        <h1>App map</h1>
        <button type="button" className="app-map-mode" onClick={onOpenFiles}>Files <span aria-hidden="true">→</span></button>
      </header>
      <MapKey />
      {view.summary.accessGate?.readable === false ? (
        <p className="app-map-notice">Couldn’t tell how all the doors in this app are set up.</p>
      ) : null}

      {selectedId ? (
        <section className="app-map-proof" aria-label="Proof in the code" tabIndex={-1} ref={proof} onKeyDown={(event) => {
          if (event.key === 'Escape') close();
        }}>
          <header className="app-map-proof-head">
            <div>
              <h2>{card?.title ?? fallback?.node.name ?? 'Find in the code'}</h2>
              {mark ? <StateMarks mark={mark} /> : null}
            </div>
            <button type="button" className="app-map-mode" onClick={close}>Close</button>
          </header>
          {card && card.kind !== 'door' ? <p>{card.detail}</p> : null}
          {card?.explanation || fallbackDoor?.access?.reason ? (
            <p>{plainWords(card?.explanation ?? fallbackDoor?.access?.reason ?? '')}</p>
          ) : null}
          <Evidence rows={card?.evidence ?? fallbackDoor?.access?.receipt?.map(({ path, line }) => ({ path, line })) ??
            (fallback?.node.path ? [{ path: fallback.node.path, line: fallback.node.startLine ?? 1 }] : [])} root={sourceRoot} />
          {isDoor ? <DoorTrace key={selectedId} id={selectedId} revision={view} onSelect={setStepId} /> : null}
          {!card && !fallback ? (
            <p role="status">{target?.id === selectedId ? 'Couldn’t find this item in the current map.' : 'Finding this item…'}</p>
          ) : null}
          {stepId ? (
            <section className="app-map-step" aria-live="polite">
              {stepDetail ? (
                <>
                  <h3>{stepDetail.node.name}</h3>
                  {stepDetail.node.summary ? <p>{stepDetail.node.summary}</p> : null}
                  <Evidence rows={places.find((place) => place.id === stepId)?.evidence ??
                    (stepDetail.node.path ? [{ path: stepDetail.node.path, line: stepDetail.node.startLine ?? 1 }] : [])} root={sourceRoot} />
                </>
              ) : <p>{step?.id === stepId ? 'Couldn’t find this step in the current map.' : 'Finding this step…'}</p>}
            </section>
          ) : null}
        </section>
      ) : null}

      <div className="app-map-picture">
        <section className="app-map-doors" aria-label={waysIn}>
          <h2>{waysIn}</h2>
          {sources.length > 0 ? <CardGroup cards={sources} selectedId={selectedId} onPick={pick} /> : null}
          {hasDoors ? (
            <div className="app-map-audiences">
              {AUDIENCES.map(([id, label]) => doors[id].length > 0 ? (
                <CardGroup key={id} label={label} cards={doors[id]} selectedId={selectedId} onPick={pick} />
              ) : null)}
            </div>
          ) : sources.length === 0 ? <p className="app-map-empty">No ways in found.</p> : null}
        </section>

        <section className="app-map-center" aria-label={view.captions.app}>
          <h2>{view.captions.app}</h2>
          <div className="app-map-core">
            <span className="app-map-name">{view.appName}</span>
            {secrets.length > 0 ? <CardGroup label="Secrets" cards={secrets} selectedId={selectedId} onPick={pick} /> : null}
          </div>
        </section>

        <section className="app-map-places" aria-label={view.captions.outputs}>
          <h2>{view.captions.outputs}</h2>
          {places.length > 0 ? <CardGroup cards={places} selectedId={selectedId} onPick={pick} /> : (
            <p className="app-map-empty">No outside services or data stores found.</p>
          )}
        </section>
      </div>

    </div>
  );
}

function CardGroup({ label, cards, selectedId, onPick }: {
  label?: string;
  cards: MapCard[];
  selectedId?: string | null;
  onPick: (id: string, button: HTMLElement) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const hidden = cards.slice(VISIBLE_CARDS);
  const showingAll = expanded || hidden.some((entry) => entry.id === selectedId);
  return (
    <div className={label ? 'app-map-group' : 'app-map-group is-plain'}>
      {label ? <h3>{label} <span>{cards.length}</span></h3> : null}
      <ul className="app-map-cards">
        {(showingAll ? cards : cards.slice(0, VISIBLE_CARDS)).map((card) => (
          <li key={card.id}>
            <button
              className={`app-map-card state-${card.state ?? 'plain'}`}
              type="button"
              aria-pressed={card.id === selectedId}
              onClick={(event) => onPick(card.id, event.currentTarget)}
            >
              <span className="app-map-card-title">{card.title}{card.kind === 'table' ? <small>Table</small> : null}</span>
              {card.detail ? <span className="app-map-card-detail">{card.detail}</span> : null}
              <StateMarks mark={card} />
            </button>
          </li>
        ))}
      </ul>
      {hidden.length > 0 ? (
        <button className="app-map-more" type="button" aria-expanded={showingAll} onClick={() => setExpanded(!showingAll)}
          disabled={showingAll && hidden.some((entry) => entry.id === selectedId)}>
          {showingAll ? 'Show fewer' : `+${hidden.length} more`}
        </button>
      ) : null}
    </div>
  );
}

/**
 * The analyzer's sentence in a reader's words. The analyzer writes its reasons to be
 * spliced after a door's name ("GET /x: a 401 in the handler…"), so on their own they
 * start lowercase; a sentence standing alone on the map starts with a capital.
 */
function plainWords(text: string): string {
  const said = text.replace(/\bendpoint(s?)\b/gi, 'door$1')
    .replace(/\bguard(s?)\b/gi, 'check$1')
    .replace(/\bRLS\b/gi, 'row rules')
    .replace(/\bverdict(s?)\b/gi, 'result$1')
    .replace(/\bzone(s?)\b/gi, 'part$1')
    .replace(/\bnode(s?)\b/gi, 'item$1');
  return said.charAt(0).toUpperCase() + said.slice(1);
}

function Evidence({ rows, root }: { rows: MapCard['evidence']; root?: string }) {
  if (rows.length === 0) return null;
  return (
    <ul className="app-map-evidence">
      {rows.map(({ path, line, snippet }, index) => {
        const label = `${path}:${line}`;
        return (
          <li key={`${label}:${index}`}>
            {root ? <a title="Open in VS Code" href={`vscode://file/${encodeURI(`${root.replaceAll('\\', '/')}/${path}`)}:${line}`}>{label}</a> : <code>{label}</code>}
            {snippet ? <pre>{snippet}</pre> : null}
          </li>
        );
      })}
    </ul>
  );
}
