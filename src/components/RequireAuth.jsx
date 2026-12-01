import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { ROUTES } from '../config/app';
import { useAuth } from '../context/AuthContext';
import BossOrb from './BossOrb';
import './RequireAuth.css';

// Sends signed-out users to the login page. Does nothing when auth is off (mock mode).
export default function RequireAuth() {
  const { status, isAuthRequired } = useAuth();
  const location = useLocation();

  if (!isAuthRequired) return <Outlet />;

  if (status === 'loading') {
    return (
      <div className="auth-splash" role="status" aria-busy="true">
        <BossOrb size={64} state="listening" />
      </div>
    );
  }

  if (status === 'signed-out') return <Navigate to={ROUTES.login} replace state={{ from: location.pathname + location.search }} />;

  return <Outlet />;
}
