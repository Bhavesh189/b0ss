import './Spinner.css';

export default function Spinner({ size = 20, label }) {
  return (
    <span className="spinner" style={{ '--spinner-size': `${size}px` }} role={label ? 'status' : undefined} aria-label={label}>
      <span className="spinner__ring" aria-hidden="true" />
    </span>
  );
}
