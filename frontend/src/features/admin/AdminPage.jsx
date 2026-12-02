import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import BrandMark from '../../components/brand/BrandMark';
import Button from '../../components/Button';
import Icon from '../../components/Icon';
import { ROUTES } from '../../config/app';
import { env } from '../../config/env';
import { useAuth } from '../../context/AuthContext';
import { controlApi, ensureControlToken } from './controlApi';
import { ActivityTab, OverviewTab, UsersTab } from './AdminAnalytics';
import { InboxTab } from './AdminInbox';
import { FeedTab } from './AdminFeed';
import './AdminPage.css';

/*
  /admin, five tabs:
    Overview | Users | Activity  — user analytics from the main B0SS API
                                   (works while the laptop is off)
    Inbox                        — feedback + "Report an issue" from users
    Server                       — start, stop and restart the B0SS server on
                                   the laptop, and read its logs.

  It talks to the laptop *controller* (env.controlUrl), which stays up while the
  B0SS API is off. Lives outside RequireAuth for that reason: with the API off
  the normal sign-in check fails, but a control token saved earlier still works.
  Non-admins (and everyone, when ADMIN_EMAILS is empty) just see "not found".
*/

const STATE_LABEL = {
  on: 'ON',
  off: 'OFF',
  starting: 'Starting',
  stopping: 'Stopping',
  restarting: 'Restarting',
  docker_unavailable: 'Docker not running',
};
const STATE_TONE = { on: 'ok', off: 'idle', docker_unavailable: 'bad' };
const SERVICES = ['all', 'api', 'relay', 'kokoro', 'controller'];
const MAX_LINES = 2000;

export default function AdminPage() {
  const { status: authStatus, user } = useAuth();
  const [token, setToken] = useState(undefined); // undefined = still deciding
  const navigate = useNavigate();

  useEffect(() => {
    if (authStatus === 'loading') return;
    let active = true;
    ensureControlToken({ canAskApi: authStatus === 'signed-in' && Boolean(user?.isAdmin) }).then((value) => active && setToken(value));
    return () => {
      active = false;
    };
  }, [authStatus, user?.isAdmin]);

  const isAdmin = authStatus === 'signed-in' && Boolean(user?.isAdmin);

  if (token === undefined && !isAdmin) {
    return (
      <div className="admin admin--center" role="status" aria-busy="true">
        <BrandMark size={44} state="thinking" />
      </div>
    );
  }

  if (!token && !isAdmin) {
    return (
      <div className="admin admin--center">
        <BrandMark size={44} />
        <h1 className="admin__lost">Page not found</h1>
        <Link to={ROUTES.home}>Back to B0SS</Link>
      </div>
    );
  }

  return <AdminShell isAdmin={isAdmin} token={token} onLostAccess={() => setToken(null)} onBack={() => navigate(ROUTES.home)} />;
}

const TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'users', label: 'Users' },
  { id: 'activity', label: 'Activity' },
  { id: 'inbox', label: 'Inbox' },
  { id: 'feed', label: 'Feed' },
  { id: 'server', label: 'Server' },
];

/**
 * Header + tabs. Analytics tabs need a signed-in admin (main API); with only a
 * saved control token (API stopped, not signed in) just the Server tab shows.
 */
function AdminShell({ isAdmin, token, onLostAccess, onBack }) {
  const tabs = isAdmin ? TABS : TABS.filter((tab) => tab.id === 'server');
  const [tab, setTab] = useState(() => {
    const fromHash = window.location.hash.replace('#', '');
    return tabs.some((t) => t.id === fromHash) ? fromHash : tabs[0].id;
  });
  const choose = (id) => {
    setTab(id);
    window.history.replaceState(null, '', `#${id}`);
  };
  // /admin#users etc. links switch tabs too
  useEffect(() => {
    const onHash = () => {
      const id = window.location.hash.replace('#', '');
      if (tabs.some((t) => t.id === id)) setTab(id);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [tabs]);

  return (
    <div className="admin">
      <header className="admin__bar">
        <button type="button" className="admin__back" onClick={onBack}>
          <Icon name="chevronLeft" size={16} />
          B0SS
        </button>
        <span className="admin__title">Admin</span>
        <BrandMark size={24} />
      </header>

      <main className="admin__main">
        {tabs.length > 1 && (
          <nav className="admin-tabs" role="tablist" aria-label="Admin sections">
            {tabs.map((t) => (
              <button key={t.id} type="button" role="tab" id={`admin-tab-${t.id}`} aria-selected={tab === t.id} aria-controls="admin-panel" className={tab === t.id ? 'is-active' : ''} onClick={() => choose(t.id)}>
                {t.label}
              </button>
            ))}
          </nav>
        )}
        <div id="admin-panel" role="tabpanel" aria-labelledby={`admin-tab-${tab}`} className="admin-panel">
          {tab === 'overview' && <OverviewTab />}
          {tab === 'users' && <UsersTab />}
          {tab === 'activity' && <ActivityTab />}
          {tab === 'inbox' && <InboxTab />}
          {tab === 'feed' && <FeedTab />}
          {tab === 'server' &&
            (token ? (
              <AdminConsole token={token} onLostAccess={onLostAccess} />
            ) : (
              <section className="admin-card">
                <p className="admin-card__sub">The laptop controller is not set up or not reachable, so the server can’t be controlled from here right now.</p>
                <p className="admin__foot">Controller: {env.controlUrl || 'not configured (VITE_CONTROL_URL)'}</p>
              </section>
            ))}
        </div>
      </main>
    </div>
  );
}

function AdminConsole({ token, onLostAccess }) {
  const [status, setStatus] = useState(null);
  const [problem, setProblem] = useState(null); // 'offline' | message
  const [pending, setPending] = useState(null);
  const [notice, setNotice] = useState(null);

  const refresh = useCallback(async () => {
    try {
      setStatus(await controlApi.status(token));
      setProblem(null);
    } catch (error) {
      if (error.code === 'unauthorized') return onLostAccess();
      setProblem(error.code === 'offline' ? 'offline' : error.message);
    }
  }, [token, onLostAccess]);

  // Poll faster while something is changing
  const busy = Boolean(status?.busy) || ['starting', 'stopping', 'restarting'].includes(status?.state);
  useEffect(() => {
    refresh();
    const id = setInterval(refresh, busy ? 2500 : 6000);
    return () => clearInterval(id);
  }, [refresh, busy]);

  async function run(action) {
    setPending(action);
    setNotice(null);
    try {
      await controlApi.action(token, action);
      await refresh();
    } catch (error) {
      if (error.code === 'unauthorized') return onLostAccess();
      setNotice(error.code === 'offline' ? 'Laptop controller is not reachable.' : error.message);
    } finally {
      setPending(null);
    }
  }

  const state = problem === 'offline' ? 'offline' : status?.state;
  const isOn = state === 'on';
  const isOff = state === 'off';
  const api = status?.services?.find((s) => s.service === 'api');

  return (
    <div className="admin-server">
        <section className="admin-card" aria-live="polite">
          <div className="admin-card__head">
            <span className={`admin-dot admin-dot--${state === 'offline' ? 'bad' : STATE_TONE[state] || 'busy'}`} aria-hidden="true" />
            <div>
              <h1 className="admin-card__state">{state === 'offline' ? 'Laptop offline' : STATE_LABEL[state] || 'Checking…'}</h1>
              <p className="admin-card__sub">
                {state === 'offline'
                  ? 'The laptop controller is not answering. The laptop may be off, asleep, or Docker / the controller is not running. Nothing can start it from here until it is back.'
                  : state === 'docker_unavailable'
                    ? 'The controller is up, but Docker Desktop is not running on the laptop.'
                    : problem || (api?.status ? `API container: ${api.status}` : 'B0SS server is stopped.')}
              </p>
            </div>
          </div>

          {state !== 'offline' && status && (
            <dl className="admin-facts">
              <div>
                <dt>API health</dt>
                <dd className={status.api.health === 'ok' ? 'is-ok' : ''}>{status.api.health === 'ok' ? 'OK' : 'Down'}</dd>
              </div>
              <div>
                <dt>Database</dt>
                <dd>{status.api.db ?? '—'}</dd>
              </div>
              <div>
                <dt>AI</dt>
                <dd>{status.api.ai ?? '—'}</dd>
              </div>
              <div>
                <dt>Uptime</dt>
                <dd>{api?.state === 'running' ? api.status.replace(/^Up\s+/i, '') : '—'}</dd>
              </div>
            </dl>
          )}

          {status?.lastAction && !status.lastAction.ok && (
            <p className="admin-card__error">
              <Icon name="alert" size={15} /> Last {status.lastAction.action} failed: {status.lastAction.error || 'see logs'}
            </p>
          )}
          {notice && (
            <p className="admin-card__error">
              <Icon name="alert" size={15} /> {notice}
            </p>
          )}

          {/* One click: the switch starts the server when it is off and stops it when it is on.
              No confirm dialog (Bhavesh's call); the label always says what a click will do. */}
          <div className="admin-actions">
            <button
              type="button"
              role="switch"
              aria-checked={isOn || state === 'starting' || state === 'restarting'}
              className={`admin-power admin-power--${isOn ? 'on' : busy || pending ? 'busy' : 'off'}`}
              disabled={state === 'offline' || state === 'docker_unavailable' || busy || Boolean(pending) || !status}
              onClick={() => run(isOn ? 'stop' : 'start')}
            >
              <span className="admin-power__track" aria-hidden="true">
                <span className="admin-power__thumb" />
              </span>
              <span className="admin-power__text">
                {pending === 'start' || state === 'starting'
                  ? 'Starting server…'
                  : pending === 'stop' || state === 'stopping'
                    ? 'Stopping server…'
                    : state === 'restarting' || pending === 'restart'
                      ? 'Restarting…'
                      : isOn
                        ? 'Server is on: click to stop'
                        : 'Server is off: click to start'}
              </span>
            </button>
            <Button variant="ghost" size="sm" icon={<Icon name="refresh" size={16} />} isLoading={pending === 'restart'} disabled={state === 'offline' || busy || !isOn || Boolean(pending)} onClick={() => run('restart')}>
              Restart
            </Button>
          </div>
          {state === 'starting' && <p className="admin-card__hint">First start builds the server and can take 10–20 minutes. Logs below show progress.</p>}
        </section>

        <LogViewer token={token} disabled={state === 'offline'} />
        <p className="admin__foot">Controller: {env.controlUrl}</p>

    </div>
  );
}

function LogViewer({ token, disabled }) {
  const [service, setService] = useState('all');
  const [lines, setLines] = useState([]);
  const [paused, setPaused] = useState(false);
  const [error, setError] = useState(null);
  const [connected, setConnected] = useState(false);
  const boxRef = useRef(null);
  const stickRef = useRef(true);
  const pausedRef = useRef(false);
  const heldRef = useRef([]);
  const idRef = useRef(0);

  pausedRef.current = paused;

  useEffect(() => {
    if (disabled) return undefined;
    const controller = new AbortController();
    let retry = null;
    setLines([]);
    heldRef.current = [];

    const connect = () => {
      setError(null);
      setConnected(true);
      controlApi
        .streamLogs(token, {
          service,
          signal: controller.signal,
          onLine: (line) => {
            const entry = { ...line, id: (idRef.current += 1) };
            if (pausedRef.current) heldRef.current.push(entry);
            else setLines((current) => [...current, entry].slice(-MAX_LINES));
          },
        })
        .catch((err) => setError(err.message))
        .finally(() => {
          if (controller.signal.aborted) return;
          setConnected(false);
          retry = setTimeout(connect, 5000); // the stream ends when containers stop; reconnect
        });
    };
    connect();
    return () => {
      controller.abort();
      clearTimeout(retry);
    };
  }, [token, service, disabled]);

  // Resume: flush what arrived while paused
  useEffect(() => {
    if (paused || heldRef.current.length === 0) return;
    const held = heldRef.current;
    heldRef.current = [];
    setLines((current) => [...current, ...held].slice(-MAX_LINES));
  }, [paused]);

  // Auto-scroll only while the reader is at the bottom
  useEffect(() => {
    const box = boxRef.current;
    if (box && stickRef.current) box.scrollTop = box.scrollHeight;
  }, [lines]);

  const onScroll = () => {
    const box = boxRef.current;
    stickRef.current = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  };

  return (
    <section className="admin-logs">
      <div className="admin-logs__bar">
        <h2>Logs</h2>
        <span className={`admin-logs__live ${connected && !disabled ? 'is-live' : ''}`}>{disabled ? 'offline' : connected ? (paused ? 'paused' : 'live') : 'reconnecting'}</span>
        <div className="admin-logs__tools">
          <div className="admin-seg" role="tablist" aria-label="Service">
            {SERVICES.map((name) => (
              <button key={name} type="button" role="tab" aria-selected={service === name} className={service === name ? 'is-active' : ''} onClick={() => setService(name)}>
                {name}
              </button>
            ))}
          </div>
          <Button size="sm" variant="ghost" onClick={() => setPaused((p) => !p)}>
            {paused ? 'Resume' : 'Pause'}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setLines([])}>
            Clear
          </Button>
        </div>
      </div>
      <div className="admin-logs__box" ref={boxRef} onScroll={onScroll} role="log" aria-live="off">
        {lines.length === 0 ? (
          <p className="admin-logs__empty">{disabled ? 'No logs while the laptop is offline.' : error || 'Waiting for log lines…'}</p>
        ) : (
          lines.map((line) => (
            <div key={line.id} className="admin-logs__line">
              <span className={`admin-logs__svc admin-logs__svc--${line.service}`}>{line.service}</span>
              <span className="admin-logs__text">{line.text}</span>
            </div>
          ))
        )}
      </div>
    </section>
  );
}
