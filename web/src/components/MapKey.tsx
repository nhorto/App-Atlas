/** @fileoverview Explains what the map’s four colours mean and how to read file connections. */
import type { MapMark } from '../../../src/model/map';
import { ARROWS, ARROW_BUDGET, type ArrowStyle } from '../mapview';

interface FileArrows {
  shown: number;
  total: number;
  all: boolean;
  onToggle: () => void;
}

const STATES = [
  ['fine', 'Fine', 'A check or row rule limits access, or this door is open on purpose.'],
  ['unknown', 'Couldn’t tell', 'The code didn’t give a clear answer.'],
  ['problem', 'Problem', 'Someone can do something they shouldn’t, or a secret was exposed.'],
  ['changed', 'Changed since last run', 'New or different from the previous run.'],
] as const;

/** Prints state in words on cards, so the colour never has to speak for itself. */
export function StateMarks({ mark, compact = false }: { mark: MapMark; compact?: boolean }) {
  if (!mark.state && !mark.changed) return null;
  return (
    <span className="map-marks">
      {STATES.filter(([id]) => id === mark.state || (id === 'changed' && mark.changed)).map(([id, title, detail]) => (
        <span key={id} className={`map-mark state-${id}`} title={detail}>
          {id === 'changed' ? (compact ? 'Changed' : title) : mark.label ?? title}
        </span>
      ))}
    </span>
  );
}

/** Shows the four states in both views and the arrow key when Files is open. */
export function MapKey({ arrows }: { arrows?: FileArrows }) {
  return (
    <div className={arrows ? 'mapkey map-state-key is-files' : 'map-state-key'} aria-label="Map key">
      <div className="mapkey-row">
        <span className="mapkey-title">Colour</span>
        {STATES.map(([id, title, detail]) => (
          <span key={id} className={`map-key-state state-${id}`} title={detail}>
            <span className="map-state-dot" aria-hidden="true" />{title}
          </span>
        ))}
      </div>
      {arrows ? (
        <div className="mapkey-row">
          <span className="mapkey-title">Arrows</span>
          {ARROWS.filter((arrow) => arrow.kind !== 'both').map((arrow) => (
            <span key={arrow.kind} className="legend-item" title={arrow.means}>
              <ArrowGlyph arrow={arrow} />{arrow.word}
            </span>
          ))}
          {arrows.shown < arrows.total || arrows.all ? (
            <button className="legend-link" onClick={arrows.onToggle}>
              {arrows.all ? `Show the top ${ARROW_BUDGET} arrows` : `Show all ${arrows.total} arrows`}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ArrowGlyph({ arrow }: { arrow: ArrowStyle }) {
  const head = <path d="M0,0 L7,3.2 L0,6.4 Z" fill="currentColor" />;
  return (
    <svg className="arrow-glyph" width="30" height="7" viewBox="0 0 30 7" aria-hidden="true">
      <line x1="1" y1="3.2" x2="29" y2="3.2" stroke="currentColor" strokeWidth="1.6" />
      {arrow.head === 'start' || arrow.head === 'both' ? <g transform="translate(8,0) rotate(180,0,3.2)">{head}</g> : null}
      {arrow.head === 'end' || arrow.head === 'both' ? <g transform="translate(22,0)">{head}</g> : null}
    </svg>
  );
}
