import './Waveform.css';

const BAR_COUNT = 24;

// Decorative bars that bounce while the assistant is listening to you.
export default function Waveform({ isActive }) {
  return (
    <div className={`waveform ${isActive ? 'waveform--active' : ''}`} aria-hidden="true">
      {Array.from({ length: BAR_COUNT }, (_, index) => (
        <span key={index} style={{ animationDelay: `${(index % 6) * 0.11}s` }} />
      ))}
    </div>
  );
}
