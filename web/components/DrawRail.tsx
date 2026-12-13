'use client';

/** The left-hand drawing rail. Every icon is a few strokes of our own. */

import { DRAW_KINDS, DRAW_LABEL, DrawKind, Tool } from '../lib/drawings';

const ICON: Record<Tool, string> = {
  cursor: 'M6 3l12 9-6 1 3 6-3 1-3-6-3 4z',
  trend: 'M5 19L19 5M3 19h4M17 5h4',
  ray: 'M5 19L21 3M3 19h4M11 13h4',
  extended: 'M2 22L22 2M7 17h4M13 7h4',
  arrow: 'M5 19L19 5M11 5h8v8',
  hline: 'M2 12h20M10 9v6M14 9v6',
  hray: 'M7 12h15M4 9v6',
  vline: 'M12 2v20M9 10h6M9 14h6',
  cross: 'M12 2v20M2 12h20',
  rect: 'M4 6h16v12H4z',
  ellipse: 'M3 12a9 6 0 1 0 18 0a9 6 0 1 0-18 0',
  fib: 'M3 4h18M3 9h18M3 14h18M3 20h18',
  measure: 'M3 17L17 3l4 4L7 21zM8 12l2 2M11 9l2 2M14 6l2 2',
  marker: 'M12 8a4 4 0 1 0 0 8a4 4 0 1 0 0-8',
  note: 'M5 5h14M12 5v14M9 19h6',
  eraser: 'M4 16l9-11 7 6-7 8H7zM9 10l7 6M12 20h9',
};

const UNDO = 'M9 6L4 11l5 5M4 11h10a6 6 0 0 1 0 12';
const CLEAR = 'M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13';

function Icon({ d }: { d: string }) {
  return (
    <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor"
      strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

export default function DrawRail({ tool, count, onTool, onUndo, onClear }: {
  tool: Tool;
  count: number;
  onTool: (t: Tool) => void;
  onUndo: () => void;
  onClear: () => void;
}) {
  const button = (t: Tool, label: string) => (
    <button
      key={t}
      className={t === tool ? 'on' : ''}
      aria-pressed={t === tool}
      aria-label={label}
      title={label}
      // Picking the tool already in hand puts it down.
      onClick={() => onTool(t === tool ? 'cursor' : t)}
    >
      <Icon d={ICON[t]} />
    </button>
  );

  return (
    <div className="draw-rail" role="toolbar" aria-label="Drawing tools" aria-orientation="vertical">
      {button('cursor', 'Cursor (Esc)')}
      <hr />
      {DRAW_KINDS.map((k: DrawKind) => button(k, DRAW_LABEL[k]))}
      <hr />
      {button('eraser', 'Eraser: click a drawing to remove it')}
      <button onClick={onUndo} aria-label="Undo drawing" title="Undo (Ctrl+Z)">
        <Icon d={UNDO} />
      </button>
      <button onClick={onClear} disabled={!count} aria-label="Remove all drawings"
        title={`Remove all drawings (${count})`}>
        <Icon d={CLEAR} />
      </button>
    </div>
  );
}
