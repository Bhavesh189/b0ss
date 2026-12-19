/*
  Admin -> Platform
  ---------------------------------------------------------------------------
  1. Mode: Test or Production, plus the message limits, the lifetime
     free-token caps (guest / free user / per message) and the most accounts
     one device may create. Test mode keeps its message count; the token caps
     apply in Production only.
       Test        every normal account gets N test messages in total, ever
                   (default 10). Google login or a payment doesn't open more;
                   top-ups are closed. Admins are unlimited.
       Production  N free messages (default 5), then Google + a recharged
                   wallet. Admins are unlimited.
  2. Admins: owners come from the server settings (ADMIN_EMAILS) and can't be
     removed here. Other admins can be added and removed. Someone becomes an
     admin only when they sign in with Google using that exact address.
  Server-side: GET/PUT/POST/DELETE /admin/platform*, admins only.
*/
import { useCallback, useEffect, useRef, useState } from 'react';
import Button from '../../components/Button';
import Icon from '../../components/Icon';
import { api } from '../../services';
import { useAuth } from '../../context/AuthContext';
import { formatRelativeDate } from '../../utils/date';
import { pollWhenVisible } from '../../utils/polling';
import { ErrorLine } from './AdminAnalytics';
import { platformStateView, healthView } from './adminPlatformState';
import './AdminPlatform.css';

/** Fills every field the tab reads, so an older or partial server response can't crash it. */
export { platformStateView as normalizeState } from './adminPlatformState';

const MODES = [
  {
    id: 'test',
    label: 'Test mode',
    body: (n) => `Every normal account gets ${n} message${n === 1 ? '' : 's'} in total. Nothing more opens, not with Google sign-in and not with a payment. Wallet top-ups are closed.`,
  },
  {
    id: 'production',
    label: 'Production mode',
    body: (n) => `Normal rules: ${n} free message${n === 1 ? '' : 's'}, then users sign in with Google and recharge their wallet to keep going.`,
  },
];

export function PlatformTab({ initialState = null } = {}) {
  const { user, refreshUser } = useAuth();
  const [state, setState] = useState(() => platformStateView(initialState));
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(null); // 'mode' | 'grant' | 'limits' | email being removed
  const [email, setEmail] = useState('');
  const [confirmMode, setConfirmMode] = useState(null);
  const busyRef = useRef(null);
  const loadSeq = useRef(0);

  // A slow load landing after a mode switch / grant / revoke must not
  // resurrect the old state, and an unreadable payload keeps the last
  // good state on screen instead of blanking the tab.
  const apply = useCallback((raw) => {
    const view = platformStateView(raw);
    if (!view) {
      setError(new Error('The server sent an unreadable platform state. Showing the last good one.'));
      return false;
    }
    setState(view);
    setError(null);
    return true;
  }, []);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const raw = await api.adminPlatform.get();
      if (seq !== loadSeq.current) return;
      apply(raw);
    } catch (err) {
      if (seq === loadSeq.current) setError(err);
    }
  }, [apply]);

  useEffect(() => {
    load();
  }, [load]);

  async function run(kind, fn) {
    if (busyRef.current) return false; // one mutation at a time, no double-fire
    busyRef.current = kind;
    loadSeq.current += 1; // any load still in flight is now stale
    setBusy(kind);
    setError(null);
    try {
      const ok = apply(await fn());
      if (ok) refreshUser?.();
      return ok;
    } catch (err) {
      setError(err);
      return false;
    } finally {
      busyRef.current = null;
      setBusy(null);
    }
  }

  const switchMode = async (mode) => {
    setConfirmMode(null);
    await run('mode', () => api.adminPlatform.setMode(mode));
  };
  const grant = async () => {
    const value = email.trim();
    if (!value) return;
    if (await run('grant', () => api.adminPlatform.grant(value))) setEmail('');
  };
  const myEmail = (user?.email || '').toLowerCase();

  return (
    <div className="ap">
      {error && <ErrorLine error={error} />}

      <section className="admin-card" aria-labelledby="ap-mode-title">
        <div className="ap__head">
          <h2 id="ap-mode-title" className="ap__title">Mode</h2>
          {state && (
            <span className={`ap-badge ap-badge--${state.mode}`}>
              <span className="ap-badge__dot" aria-hidden="true" />
              {state.mode === 'test' ? 'Test mode is on' : 'Production mode is on'}
            </span>
          )}
        </div>
        <div className="ap-modes" role="radiogroup" aria-label="Platform mode">
          {MODES.map((m) => {
            const active = state?.mode === m.id;
            return (
              <button
                key={m.id}
                type="button"
                role="radio"
                aria-checked={active}
                className={`ap-mode ${active ? 'is-active' : ''}`}
                disabled={!state || busy !== null}
                onClick={() => !active && setConfirmMode(m.id)}
              >
                <span className="ap-mode__top">
                  <span className="ap-mode__radio" aria-hidden="true" />
                  <span className="ap-mode__label">{m.label}</span>
                </span>
                <span className="ap-mode__body">{m.body(m.id === 'test' ? state?.testMessageLimit ?? 10 : state?.freeMessageLimit ?? 5)}</span>
              </button>
            );
          })}
        </div>
        {confirmMode && (
          <div className="ap-confirm" role="alertdialog" aria-label="Confirm mode change">
            <p>
              Switch to <strong>{confirmMode === 'test' ? 'Test mode' : 'Production mode'}</strong>? It applies to every user within a few seconds.
            </p>
            <div className="ap-confirm__actions">
              <Button variant="ghost" size="sm" disabled={busy === 'mode'} onClick={() => setConfirmMode(null)}>Cancel</Button>
              <Button variant="primary" size="sm" isLoading={busy === 'mode'} onClick={() => switchMode(confirmMode)}>Switch</Button>
            </div>
          </div>
        )}
        {state && <LimitsEditor state={state} busy={busy === 'limits'} onSave={(body) => run('limits', () => api.adminPlatform.setLimits(body))} />}
        {state?.modeChangedAt && (
          <p className="ap__foot">
            Last changed {formatRelativeDate(state.modeChangedAt)}
            {state.modeChangedBy ? ` by ${state.modeChangedBy}` : ''}. Admins are unlimited in both modes.
          </p>
        )}
      </section>

      <section className="admin-card" aria-labelledby="ap-admins-title">
        <div className="ap__head">
          <h2 id="ap-admins-title" className="ap__title">Admins</h2>
          {state && <span className="ap__count">{state.admins.length}</span>}
        </div>
        <p className="ap__sub">An address becomes an admin only after its owner signs in with Google using that exact address.</p>

        <div className="ap-add">
          <label className="ap-add__field">
            <span className="visually-hidden">Google email address</span>
            <input
              type="email"
              inputMode="email"
              autoComplete="off"
              placeholder="name@gmail.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && grant()}
            />
          </label>
          <Button variant="primary" size="md" isLoading={busy === 'grant'} disabled={!email.trim() || busy !== null} onClick={grant}>Make admin</Button>
        </div>

        <ul className="ap-list">
          {state?.admins.map((a) => (
            <li key={a.email} className="ap-row">
              <span className="ap-row__who">
                <span className="ap-row__email">{a.email}</span>
                <span className="ap-row__meta">
                  {a.owner ? 'Owner, set on the server' : `Added${a.grantedBy ? ` by ${a.grantedBy}` : ''}${a.grantedAt ? ` ${formatRelativeDate(a.grantedAt)}` : ''}`}
                  {' · '}
                  {a.active ? `Signed in${a.name ? ` as ${a.name}` : ''}` : 'Not signed in with Google yet'}
                </span>
              </span>
              {a.owner ? (
                <span className="ap-row__tag"><Icon name="lock" size={13} /> Owner</span>
              ) : (
                <Button
                  variant="ghost"
                  size="sm"
                  isLoading={busy === a.email}
                  disabled={busy !== null && busy !== a.email}
                  onClick={() => run(a.email, () => api.adminPlatform.revoke(a.email))}
                  aria-label={`Remove ${a.email} from admins`}
                >
                  {a.email === myEmail ? 'Remove me' : 'Remove'}
                </Button>
              )}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

/** Message limits + token caps + the per-device account limit. */
function LimitsEditor({ state, busy, onSave }) {
  const [test, setTest] = useState(String(state.testMessageLimit));
  const [free, setFree] = useState(String(state.freeMessageLimit));
  const [guestCap, setGuestCap] = useState(String(state.guestTokenCap));
  const [freeCap, setFreeCap] = useState(String(state.freeTokenCap));
  const [perMsg, setPerMsg] = useState(String(state.perMessageTokenCap));
  const [perDevice, setPerDevice] = useState(String(state.maxAccountsPerDevice));
  useEffect(() => {
    setTest(String(state.testMessageLimit));
    setFree(String(state.freeMessageLimit));
    setGuestCap(String(state.guestTokenCap));
    setFreeCap(String(state.freeTokenCap));
    setPerMsg(String(state.perMessageTokenCap));
    setPerDevice(String(state.maxAccountsPerDevice));
  }, [state.testMessageLimit, state.freeMessageLimit, state.guestTokenCap, state.freeTokenCap, state.perMessageTokenCap, state.maxAccountsPerDevice]);

  const testN = Number(test);
  const freeN = Number(free);
  const guestN = Number(guestCap);
  const freeCapN = Number(freeCap);
  const perMsgN = Number(perMsg);
  const perDeviceN = Number(perDevice);
  const capOk = (n) => Number.isInteger(n) && n >= 0 && n <= 100_000_000;
  const valid =
    Number.isInteger(testN) && testN >= 1 && testN <= 1000 &&
    Number.isInteger(freeN) && freeN >= 0 && freeN <= 1000 &&
    capOk(guestN) && capOk(freeCapN) && capOk(perMsgN) &&
    Number.isInteger(perDeviceN) && perDeviceN >= 1 && perDeviceN <= 100;
  const changed =
    testN !== state.testMessageLimit || freeN !== state.freeMessageLimit ||
    guestN !== state.guestTokenCap || freeCapN !== state.freeTokenCap ||
    perMsgN !== state.perMessageTokenCap || perDeviceN !== state.maxAccountsPerDevice;

  return (
    <div className="ap-limits">
      <label className="ap-limit">
        <span className="ap-limit__label">Test mode messages</span>
        <input type="number" min="1" max="1000" inputMode="numeric" value={test} onChange={(e) => setTest(e.target.value)} />
        <span className="ap-limit__hint">per account, in total</span>
      </label>
      <label className="ap-limit">
        <span className="ap-limit__label">Production free messages</span>
        <input type="number" min="0" max="1000" inputMode="numeric" value={free} onChange={(e) => setFree(e.target.value)} />
        <span className="ap-limit__hint">per account, before recharge</span>
      </label>
      <label className="ap-limit">
        <span className="ap-limit__label">Guest token cap</span>
        <input type="number" min="0" max="100000000" inputMode="numeric" value={guestCap} onChange={(e) => setGuestCap(e.target.value)} />
        <span className="ap-limit__hint">free tokens in total (guest)</span>
      </label>
      <label className="ap-limit">
        <span className="ap-limit__label">Free user token cap</span>
        <input type="number" min="0" max="100000000" inputMode="numeric" value={freeCap} onChange={(e) => setFreeCap(e.target.value)} />
        <span className="ap-limit__hint">free tokens in total (Google / email)</span>
      </label>
      <label className="ap-limit">
        <span className="ap-limit__label">Per-message token cap</span>
        <input type="number" min="0" max="100000000" inputMode="numeric" value={perMsg} onChange={(e) => setPerMsg(e.target.value)} />
        <span className="ap-limit__hint">most tokens one unpaid message may spend</span>
      </label>
      <label className="ap-limit">
        <span className="ap-limit__label">Accounts per device</span>
        <input type="number" min="1" max="100" inputMode="numeric" value={perDevice} onChange={(e) => setPerDevice(e.target.value)} />
        <span className="ap-limit__hint">most accounts one device may create</span>
      </label>
      <Button
        variant="secondary"
        size="md"
        isLoading={busy}
        disabled={!valid || !changed}
        onClick={() => onSave({ testMessageLimit: testN, freeMessageLimit: freeN, guestTokenCap: guestN, freeTokenCap: freeCapN, perMessageTokenCap: perMsgN, maxAccountsPerDevice: perDeviceN })}
      >
        Save limits
      </Button>
    </div>
  );
}

/* ------------------------------------------------------------------ Health */

const mb = (bytes) => (typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0 ? `${Math.round(bytes / 1048576).toLocaleString('en-IN')} MB` : '—');
const gb = (bytes) => (typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0 ? `${(bytes / 1073741824).toFixed(1)} GB` : '—');
function duration(sec) {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '—';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}

/** Read-only view of the Oracle server: API, database, memory, disk, hunt queue. Refreshes every 15 s. */
export function HealthTab({ initialData = null } = {}) {
  const [data, setData] = useState(() => healthView(initialData));
  const [error, setError] = useState(null);

  useEffect(() => {
    let active = true;
    let seq = 0;
    const load = () => {
      const mine = ++seq;
      api.adminPlatform
        .health()
        .then((raw) => {
          if (!active || mine !== seq) return; // a slow older poll never overwrites a newer one
          const view = healthView(raw);
          if (view) {
            setData(view);
            setError(null);
          } // unreadable payload: keep the last good figures
        })
        .catch((err) => active && mine === seq && setError(err));
    };
    load();
    const stopPolling = pollWhenVisible(load, 15000);
    return () => {
      active = false;
      stopPolling();
    };
  }, []);

  const memUsed = data?.container?.usedBytes;
  const memLimit = data?.container?.limitBytes;
  const host = data?.host;
  const swapUsed = host?.swapTotalBytes != null && host?.swapFreeBytes != null ? host.swapTotalBytes - host.swapFreeBytes : null;
  const AI_TEXT = { reachable: 'Reachable', error: 'Answering with errors', unreachable: 'Not reachable', not_configured: 'Not configured', unknown: 'Unknown' };
  const api_ = data?.api;
  const hostLoad = host?.load ?? [];
  const ramUsed = host?.totalBytes != null && host?.availableBytes != null ? host.totalBytes - host.availableBytes : null;
  const rows = data && host
    ? [
        ['API', api_ ? (api_.ok ? 'Running' : 'Down') : 'Unknown', `up ${duration(api_?.uptimeSec)} · Node ${api_?.node ?? '—'}`, api_?.ok ? 'ok' : api_ ? 'bad' : 'warn'],
        ['Database', data.db === 'up' ? 'Connected' : data.db === 'down' ? 'Not connected' : 'Unknown', 'MongoDB Atlas', data.db === 'up' ? 'ok' : data.db === 'down' ? 'bad' : 'warn'],
        ['AI provider', AI_TEXT[data.ai?.state] ?? '—', data.ai?.ms != null ? `answered in ${data.ai.ms} ms` : '', data.ai?.state === 'reachable' ? 'ok' : data.ai?.state ? 'bad' : 'warn'],
        ['CPU', host.cpus != null ? `${host.cpus} CPU` : '—', `load ${hostLoad.length ? hostLoad.join(' / ') : '—'}`, host.cpus != null && hostLoad[0] > host.cpus * 1.5 ? 'warn' : 'ok'],
        ['RAM', `${mb(ramUsed)} of ${mb(host.totalBytes)} used`, memLimit ? `app ${mb(memUsed)} of ${mb(memLimit)}` : `app ${mb(api_?.rssBytes)}`, host.totalBytes && host.availableBytes != null && host.availableBytes / host.totalBytes < 0.1 ? 'warn' : 'ok'],
        ['Swap', swapUsed != null ? `${mb(swapUsed)} of ${mb(host.swapTotalBytes)} used` : '—', '', swapUsed != null && host.swapTotalBytes && swapUsed / host.swapTotalBytes > 0.8 ? 'warn' : 'ok'],
        ['Disk', data.disk ? `${gb(data.disk.freeBytes)} free of ${gb(data.disk.totalBytes)}` : '—', 'hunts, files, memory', data.disk?.totalBytes && data.disk.freeBytes != null && data.disk.freeBytes / data.disk.totalBytes < 0.1 ? 'warn' : 'ok'],
        ['Hunts', data.queue ? `${data.queue.huntsRunning ?? '—'} running · ${data.queue.huntsQueued ?? '—'} waiting` : '—', data.queue ? `max ${data.queue.maxConcurrentHunts ?? '—'} at a time · ${data.queue.huntsFailed24h ?? '—'} failed in 24 h` : '', 'ok'],
        ['API restarts', `${data.restarts?.last24h ?? '—'} in 24 h`, data.restarts?.lastStartAt ? `last start ${new Date(data.restarts.lastStartAt).toLocaleString('en-IN')}` : '', (data.restarts?.last24h ?? 0) > 5 ? 'warn' : 'ok'],
        ['Server up for', duration(host.uptimeSec), 'Oracle VM, runs non-stop', 'ok'],
      ]
    : [];

  return (
    <div className="ap">
      {error && <ErrorLine error={error} />}
      <section className="admin-card" aria-labelledby="ap-health-title" aria-live="polite">
        <div className="ap__head">
          <h2 id="ap-health-title" className="ap__title">Server health</h2>
          {data?.checkedAt && <span className="ap__sub">Checked {new Date(data.checkedAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>}
        </div>
        {!data && !error && <p className="ap__sub">Checking…</p>}
        <ul className="ap-list">
          {rows.map(([label, value, hint, tone]) => (
            <li key={label} className="ap-row">
              <span className="ap-row__who">
                <span className="ap-row__email">{label}</span>
                {hint && <span className="ap-row__meta">{hint}</span>}
              </span>
              <span className={`ap-health ap-health--${tone}`}>{value}</span>
            </li>
          ))}
        </ul>
      </section>
      {data && (
        <section className="admin-card" aria-labelledby="ap-errors-title">
          <h2 id="ap-errors-title" className="ap__title">Last errors</h2>
          {data.recentErrors.length ? (
            <ul className="ap-list">
              {data.recentErrors.map((e, i) => (
                <li key={`${i}-${e.at ?? ''}-${e.message}`} className="ap-row">
                  <span className="ap-row__who">
                    <span className="ap-row__email ap-row__mono">{e.message}</span>
                    {e.at && <span className="ap-row__meta">{new Date(e.at).toLocaleString('en-IN')}</span>}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="ap__sub">No errors since the last start.</p>
          )}
        </section>
      )}
    </div>
  );
}
