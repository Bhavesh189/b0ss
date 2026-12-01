import './BossOrb.css';

/*
  The animated gradient orb that represents the assistant.
  `state` changes the animation: idle, listening or speaking.
*/
export default function BossOrb({ size = 40, state = 'idle' }) {
  return (
    <span
      className={`boss-orb boss-orb--${state}`}
      style={{ '--orb-size': `${size}px` }}
      aria-hidden="true"
    >
      <span className="boss-orb__glow" />
      <span className="boss-orb__core" />
    </span>
  );
}
