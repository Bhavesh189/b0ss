/*
  ScreenScene.jsx
  ---------------------------------------------------------------------------
  What plays on the operator's computer screen, one small SVG scene per
  action. Drawn in a 100 × 80 box; BotFigure maps that box onto the
  tilted (3/4) laptop screen. Motion is plain CSS keyframes (ScreenScene.css),
  so scenes cost nothing in JS and freeze under reduced motion.

  Colours: `currentColor` is the theme glow; `.scr-dim` is a muted line.
*/

import './ScreenScene.css';

const rows = (count, fn) => Array.from({ length: count }, (_, index) => fn(index));

/** Bars of pseudo-text with varied widths (stable per index). */
const widthAt = (index, min = 30, spread = 50) => min + ((index * 37) % spread);

function Lines({ x = 6, y = 8, count = 8, gap = 7, min, spread, className = 'scr-dim', h = 2.6 }) {
  return rows(count, (i) => <rect key={i} className={className} x={x} y={y + i * gap} width={widthAt(i, min, spread)} height={h} rx={1} />);
}

/** Terminal: prompt lines scrolling fast, blinking cursor. */
function Terminal() {
  return (
    <g>
      <g className="scr-scroll scr-scroll--fast" style={{ '--step': '60px' }}>
        {rows(22, (i) => (
          <g key={i} transform={`translate(0 ${6 + i * 6})`}>
            <rect className="scr-hot" x={5} y={0} width={3} height={2.6} rx={0.6} />
            <rect className={i % 4 === 0 ? 'scr-hot' : 'scr-dim'} x={10} y={0} width={widthAt(i, 18, 60)} height={2.6} rx={1} />
          </g>
        ))}
      </g>
      <rect className="scr-hot scr-blink" x={5} y={72} width={4} height={3.4} />
    </g>
  );
}

/** Search: query typing into a bar, results scrolling under it. */
function Search() {
  return (
    <g>
      <g className="scr-scroll" style={{ '--step': '66px' }}>
        {rows(14, (i) => (
          <g key={i} transform={`translate(0 ${22 + i * 11})`}>
            <rect className="scr-hot" x={6} y={0} width={widthAt(i, 26, 30)} height={2.8} rx={1} />
            <rect className="scr-dim" x={6} y={4.5} width={widthAt(i + 3, 50, 36)} height={2.2} rx={1} />
          </g>
        ))}
      </g>
      <rect className="scr-panel" x={0} y={0} width={100} height={17} />
      <rect className="scr-frame" x={6} y={4} width={88} height={9} rx={4.5} />
      <circle className="scr-frame" cx={12} cy={8.5} r={2.2} />
      <rect className="scr-hot scr-type" x={17} y={7.2} width={46} height={2.6} rx={1} />
    </g>
  );
}

/** Browse: browser chrome + page content scrolling. */
function Browse() {
  return (
    <g>
      <g className="scr-scroll scr-scroll--slow" style={{ '--step': '68px' }}>
        {rows(5, (i) => (
          <g key={i} transform={`translate(0 ${18 + i * 34})`}>
            <rect className="scr-block" x={8} y={0} width={36} height={22} rx={2} />
            <Lines x={50} y={2} count={3} gap={6} min={24} spread={20} />
            <Lines x={8} y={27} count={1} min={60} spread={20} />
          </g>
        ))}
      </g>
      <rect className="scr-panel" x={0} y={0} width={100} height={13} />
      {[6, 11, 16].map((cx) => (
        <circle key={cx} className="scr-dim" cx={cx} cy={6.5} r={1.6} />
      ))}
      <rect className="scr-frame" x={22} y={3} width={70} height={7} rx={3.5} />
      <rect className="scr-hot" x={26} y={5.6} width={30} height={1.8} rx={0.9} />
    </g>
  );
}

/** Recon / scan: radar sweep plus a growing port list. */
function Recon() {
  return (
    <g>
      <circle className="scr-frame" cx={28} cy={40} r={22} />
      <circle className="scr-frame" cx={28} cy={40} r={13} />
      <path className="scr-frame" d="M6 40h44M28 18v44" />
      <path className="scr-hot scr-sweep" d="M28 40 L28 18 A22 22 0 0 1 47 29 Z" opacity={0.55} />
      {[
        [36, 30],
        [18, 48],
        [40, 50],
      ].map(([cx, cy], i) => (
        <circle key={i} className="scr-hot scr-ping" style={{ animationDelay: `${i * 0.7}s` }} cx={cx} cy={cy} r={1.8} />
      ))}
      <g className="scr-scroll" style={{ '--step': '63px' }}>
        {rows(16, (i) => (
          <g key={i} transform={`translate(58 ${8 + i * 7})`}>
            <rect className="scr-hot" x={0} y={0} width={9} height={2.6} rx={1} />
            <rect className="scr-dim" x={12} y={0} width={widthAt(i, 10, 18)} height={2.6} rx={1} />
          </g>
        ))}
      </g>
    </g>
  );
}

/** Files: file icons lighting up in turn, code scrolling below. */
function Files() {
  return (
    <g>
      <g className="scr-scroll" style={{ '--step': '60px' }}>
        {rows(18, (i) => (
          <rect key={i} className={i % 3 === 0 ? 'scr-hot' : 'scr-dim'} x={6 + (i % 4) * 4} y={36 + i * 5} width={widthAt(i, 16, 50)} height={2.2} rx={1} />
        ))}
      </g>
      <rect className="scr-panel" x={0} y={0} width={100} height={32} />
      {[8, 34, 60].map((x, i) => (
        <g key={x} className="scr-file" style={{ animationDelay: `${i * 0.6}s` }}>
          <path className="scr-frame" d={`M${x} 5h16l6 6v16h-22z`} />
          <path className="scr-frame" d={`M${x + 16} 5v6h6`} />
        </g>
      ))}
    </g>
  );
}

/** Write: a document page that fills up line by line. */
function Write() {
  return (
    <g>
      <rect className="scr-page" x={18} y={4} width={64} height={74} rx={2} />
      <rect className="scr-hot" x={24} y={10} width={30} height={3.6} rx={1} />
      {rows(9, (i) => (
        <rect key={i} className="scr-ink scr-fill" style={{ animationDelay: `${i * 0.45}s` }} x={24} y={20 + i * 6} width={widthAt(i, 34, 18)} height={2.4} rx={1} />
      ))}
    </g>
  );
}

/** Memory: recall cards flipping past. */
function Memory() {
  return (
    <g>
      {rows(3, (i) => (
        <g key={i} className="scr-card" style={{ animationDelay: `${i * 0.9}s` }}>
          <rect className="scr-block" x={22} y={14} width={56} height={40} rx={3} />
          <Lines x={28} y={22} count={3} gap={7} min={24} spread={20} />
        </g>
      ))}
      <Lines x={22} y={62} count={2} gap={6} min={40} spread={16} />
    </g>
  );
}

/** Spawn: main terminal plus a small second window with a mini figure. */
function Spawn() {
  return (
    <g>
      <Terminal />
      <g className="scr-popup">
        <rect className="scr-panel scr-frame" x={54} y={34} width={40} height={36} rx={2} />
        <circle className="scr-hot" cx={74} cy={46} r={4} />
        <path className="scr-hot" d="M66 63 q8 -12 16 0z" />
      </g>
    </g>
  );
}

/** Schedule: clock with a turning hand and a small calendar. */
function Schedule() {
  return (
    <g>
      <circle className="scr-frame" cx={30} cy={40} r={20} />
      <path className="scr-hot scr-hand" d="M30 40 L30 25" strokeWidth={2.4} />
      <path className="scr-dim-stroke" d="M30 40 L40 40" strokeWidth={2} />
      {rows(12, (i) => (
        <rect key={i} className={i === 6 ? 'scr-hot scr-blink' : 'scr-block'} x={58 + (i % 4) * 9} y={24 + Math.floor(i / 4) * 10} width={7} height={7} rx={1} />
      ))}
    </g>
  );
}

/** Approval: a dialog waiting on the user. */
function Approval() {
  return (
    <g>
      <Lines count={10} />
      <rect className="scr-panel scr-frame scr-pulse" x={16} y={20} width={68} height={40} rx={3} />
      <rect className="scr-hot" x={24} y={28} width={40} height={3} rx={1} />
      <rect className="scr-dim" x={24} y={35} width={52} height={2.4} rx={1} />
      <rect className="scr-frame" x={24} y={46} width={22} height={8} rx={2} />
      <rect className="scr-hot" x={54} y={46} width={22} height={8} rx={2} />
    </g>
  );
}

/** Vault / connect: a lock and a key slot. */
function Vault() {
  return (
    <g>
      <rect className="scr-frame scr-pulse" x={38} y={34} width={24} height={20} rx={3} />
      <path className="scr-frame" d="M43 34v-6a7 7 0 0 1 14 0v6" />
      <circle className="scr-hot" cx={50} cy={43} r={2.6} />
      {rows(6, (i) => (
        <circle key={i} className="scr-hot scr-ping" style={{ animationDelay: `${i * 0.25}s` }} cx={30 + i * 8} cy={66} r={1.6} />
      ))}
    </g>
  );
}

/** Thinking: a quiet page with a blinking cursor. */
function Think() {
  return (
    <g>
      <Lines count={5} />
      <rect className="scr-hot scr-blink" x={6} y={44} width={4} height={3.4} />
    </g>
  );
}

function Done() {
  return (
    <g>
      <Lines count={10} />
      <circle className="scr-hot-fill" cx={50} cy={40} r={14} />
      <path className="scr-check" d="M43 40l5 5 9-10" />
    </g>
  );
}

function ErrorScene() {
  return (
    <g>
      <Lines count={10} className="scr-err-dim" />
      <circle className="scr-err" cx={50} cy={40} r={14} />
      <path className="scr-x" d="M45 35l10 10M55 35l-10 10" />
    </g>
  );
}

const SCENE_VIEWS = Object.assign(Object.create(null), {
  think: Think,
  search: Search,
  browse: Browse,
  recon: Recon,
  terminal: Terminal,
  files: Files,
  write: Write,
  memory: Memory,
  spawn: Spawn,
  schedule: Schedule,
  approval: Approval,
  vault: Vault,
  done: Done,
  error: ErrorScene,
});

export default function ScreenScene({ scene }) {
  const View = SCENE_VIEWS[scene] ?? Think;
  return (
    <g className="scr" data-scene={scene}>
      <View />
    </g>
  );
}
