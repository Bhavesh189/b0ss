import { Link } from 'react-router-dom';
import BossOrb from '../components/BossOrb';

export default function NotFoundPage() {
  return (
    <div className="page" style={{ textAlign: 'center', paddingTop: 96 }}>
      <BossOrb size={64} />
      <h1 style={{ marginTop: 24 }}>Page not found</h1>
      <p className="muted" style={{ marginTop: 8 }}>
        This page doesn't exist. <Link to="/" style={{ color: 'var(--accent)' }}>Back to chat</Link>
      </p>
    </div>
  );
}
