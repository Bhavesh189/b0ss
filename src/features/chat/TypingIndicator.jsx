import './TypingIndicator.css';

export default function TypingIndicator({ label }) {
  return (
    <div className="typing-indicator" role="status" aria-label={label}>
      <span />
      <span />
      <span />
    </div>
  );
}
