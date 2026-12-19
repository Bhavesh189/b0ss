import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Avatar from '../../components/Avatar';
import Button from '../../components/Button';
import Icon from '../../components/Icon';
import { api } from '../../services';
import AdminUsage from './AdminUsage';
import { adminOverview } from './adminOverviewRows';
import { adminActivityPage, adminUserDetail, adminUsersPage, blockedNotice } from './adminUserRows';
import { pollWhenVisible } from '../../utils/polling';
import './AdminAnalytics.css';
import { handleTabListKeyDown } from '../../utils/tabKeys';

/*
  Admin → Overview / Users / Activity. All from the main B0SS API
  (GET /admin/stats, /admin/users, /admin/users/:id, /admin/activity,
  /admin/export.csv).
  The activity log holds metadata only: what happened and when, never what
  anyone wrote. Charts are plain SVG drawn with the theme's colours.
*/

const TYPE_LABEL = Object.assign(Object.create(null), { guest: 'Guest', google: 'Google', email: 'Email' });

export const EVENT_LABEL = Object.assign(Object.create(null), {
  signup: 'Signed up',
  login: 'Logged in',
  logout: 'Logged out',
  guest_created: 'Guest created',
  guest_upgraded: 'Guest saved',
  google_linked: 'Google linked',
  message_sent: 'Message sent',
  hunt_started: 'Hunt started',
  hunt_finished: 'Hunt finished',
  settings_changed: 'Settings changed',
  admin_granted: 'Made admin',
  admin_revoked: 'Removed admin',
  account_blocked: 'Account blocked',
  account_unblocked: 'Account unblocked',
  account_deleted: 'Account deleted',
  mode_changed: 'Mode changed',
  tokens_granted: 'Tokens granted',
});

const METHOD_LABEL = Object.assign(Object.create(null), { email: 'email', google: 'Google', guest: 'guest' });
const number = new Intl.NumberFormat('en-IN');
const fmt = (n) => number.format(typeof n === 'number' && Number.isFinite(n) ? n : 0);

function formatDate(iso, { time = false } = {}) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-IN', time ? { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' } : { day: 'numeric', month: 'short', year: 'numeric' });
}

function relative(iso) {
  if (!iso) return 'never';
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (!Number.isFinite(mins)) return 'never';
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days < 31 ? `${days} d ago` : formatDate(iso);
}

/** Exact local date-time ("7 Dec 2026, 2:09 pm") for hovers and the detail view. */
function exactDateTime(iso) {
  if (!iso) return 'never';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'never';
  return d.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
}

function describeEvent(e) {
  const base = EVENT_LABEL[e.type] ?? e.type;
  const bits = [];
  if (e.method === 'guest') {
    if (e.type !== 'guest_created') bits.push('as guest');
  } else if (e.method) bits.push(`with ${METHOD_LABEL[e.method] ?? e.method}`);
  if (e.meta?.via === 'voice') bits.push('on a call');
  if (e.meta?.outcome && e.meta.outcome !== 'done') bits.push(`(${e.meta.outcome})`);
  if (e.meta?.keys?.length) bits.push(`· ${e.meta.keys.join(', ')}`);
  if (e.meta?.email) bits.push(`· ${e.meta.email}`);
  if (e.meta?.mode) bits.push(`· ${e.meta.mode === 'test' ? 'Test' : 'Production'}`);
  return [base, ...bits].join(' ');
}

export function useAdminFetch(load, deps) {
  const [state, setState] = useState({ data: null, error: null, loading: true });
  const reload = useCallback(() => {
    let alive = true;
    setState((s) => ({ ...s, loading: true, error: null }));
    load()
      .then((data) => alive && setState({ data, error: null, loading: false }))
      .catch((error) => alive && setState((s) => ({ data: s.data, error, loading: false })));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => reload(), [reload]);
  return { ...state, reload };
}

export function ErrorLine({ error }) {
  return (
    <p className="admin-card__error">
      <Icon name="alert" size={15} /> {error.code === 'network' ? 'B0SS API is not reachable right now.' : error.message}
    </p>
  );
}

/* ------------------------------------------------------------------ Overview */

export function OverviewTab() {
  const [days, setDays] = useState(30);
  const { data: raw, error, loading } = useAdminFetch(() => api.adminAnalytics.stats({ days }), [days]);
  // Coerce at the edge: a partial/junk payload renders "—" / empty
  // charts, never a crash or NaN (see adminOverviewRows).
  const data = adminOverview(raw);

  return (
    <div className="aa">
      {error && <ErrorLine error={error} />}
      <div className="aa-stats">
        <StatCard label="Total users" value={data?.totals.users ?? undefined} hint={data?.totals.guests != null && `${fmt(data.totals.guests)} guests`} />
        <StatCard label="New this month" value={data?.newUsers.month ?? undefined} hint={data?.newUsers.today != null && data?.newUsers.week != null && `${fmt(data.newUsers.today)} today · ${fmt(data.newUsers.week)} this week`} />
        <StatCard label="Active today" value={data?.active.last24h ?? undefined} hint={data?.active.last7d != null && data?.active.last30d != null && `${fmt(data.active.last7d)} in 7 days · ${fmt(data.active.last30d)} in 30`} />
        <StatCard label="Google users" value={data?.totals.google ?? undefined} hint={data?.totals.emailOnly != null && `${fmt(data.totals.emailOnly)} email-only`} />
      </div>
      {data?.inboxOpen > 0 && <p className="aa-inbox-note">{fmt(data.inboxOpen)} open {data.inboxOpen === 1 ? 'message' : 'messages'} in the Inbox.</p>}

      <section className="admin-card aa-chart-card" aria-labelledby="aa-daily">
        <div className="aa-card-head">
          <h2 id="aa-daily" className="aa-card-title">Signups and logins per day</h2>
          <div className="admin-seg" role="tablist" onKeyDown={handleTabListKeyDown} aria-label="Period">
            {[7, 30, 90].map((value) => (
              <button key={value} type="button" role="tab" aria-selected={days === value} className={days === value ? 'is-active' : ''} onClick={() => setDays(value)}>
                {value}d
              </button>
            ))}
          </div>
        </div>
        {data?.daily.length ? <LineChart rows={data.daily} /> : <p className="admin-card__sub">{data ? 'No data yet.' : loading ? 'Loading…' : '—'}</p>}
      </section>

      <section className="admin-card aa-chart-card" aria-labelledby="aa-monthly">
        <div className="aa-card-head">
          <h2 id="aa-monthly" className="aa-card-title">New users per month</h2>
        </div>
        {data?.monthly.length ? <BarChart rows={data.monthly} /> : <p className="admin-card__sub">{data ? 'No data yet.' : loading ? 'Loading…' : '—'}</p>}
      </section>

      <AdminUsage />
    </div>
  );
}

function StatCard({ label, value, hint }) {
  return (
    <div className="aa-stat">
      <span className="aa-stat__label">{label}</span>
      <strong className="aa-stat__value">{value === undefined ? '—' : fmt(value)}</strong>
      {hint && <span className="aa-stat__hint">{hint}</span>}
    </div>
  );
}

const shortDay = (key) => new Date(`${key}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const shortMonth = (key) => new Date(`${key}-01T00:00:00Z`).toLocaleDateString('en-IN', { month: 'short', timeZone: 'UTC' });

/** Chart width follows its container, so axis text stays readable on phones. */
function useChartWidth(fallback = 640) {
  const ref = useRef(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const measure = () => {
      const w = Math.round(el.clientWidth);
      if (w > 0) setWidth(Math.max(280, w)); // 0 = not laid out yet: keep the last width
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

/** Two-line daily chart (signups, logins). Hover / tap a day for its numbers. */
function LineChart({ rows }) {
  const [hover, setHover] = useState(null);
  const [boxRef, W] = useChartWidth();
  const H = W < 480 ? 180 : 210;
  const pad = { l: 30, r: 10, t: 12, b: 24 };
  const max = Math.max(1, ...rows.flatMap((r) => [r.signups, r.logins]));
  const step = (W - pad.l - pad.r) / Math.max(1, rows.length - 1);
  const x = (i) => pad.l + i * step;
  const y = (v) => pad.t + (H - pad.t - pad.b) * (1 - v / max);
  const path = (key) => rows.map((r, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(r[key]).toFixed(1)}`).join(' ');
  const ticks = [0, Math.ceil(max / 2), max].filter((v, i, a) => a.indexOf(v) === i);
  const labelEvery = Math.ceil(rows.length / (W < 480 ? 4 : 7));
  const svgRef = useRef(null);

  const pick = (event) => {
    const box = svgRef.current?.getBoundingClientRect();
    if (!box) return;
    const px = ((event.clientX - box.left) / box.width) * W;
    setHover(Math.min(rows.length - 1, Math.max(0, Math.round((px - pad.l) / step))));
  };
  const active = hover === null ? null : rows[hover];
  const total = (key) => rows.reduce((sum, r) => sum + r[key], 0);

  return (
    <div className="aa-chart" ref={boxRef}>
      <div className="aa-legend">
        <span className="aa-legend__item aa-legend__item--signups">Signups · {fmt(total('signups'))}</span>
        <span className="aa-legend__item aa-legend__item--logins">Logins · {fmt(total('logins'))}</span>
        <span className="aa-legend__focus" aria-live="polite">
          {active ? `${shortDay(active.date)}: ${active.signups} signups, ${active.logins} logins` : ''}
        </span>
      </div>
      <svg ref={svgRef} viewBox={`0 0 ${W} ${H}`} className="aa-svg" role="img" aria-label="Daily signups and logins" onPointerMove={pick} onPointerDown={pick} onPointerLeave={() => setHover(null)}>
        {ticks.map((v) => (
          <g key={v}>
            <line x1={pad.l} x2={W - pad.r} y1={y(v)} y2={y(v)} className="aa-grid" />
            <text x={pad.l - 6} y={y(v) + 4} className="aa-axis" textAnchor="end">
              {v}
            </text>
          </g>
        ))}
        {rows.map((r, i) =>
          (i % labelEvery === 0 && rows.length - 1 - i >= labelEvery / 2) || i === rows.length - 1 ? (
            <text key={r.date} x={x(i)} y={H - 6} className="aa-axis" textAnchor={i === 0 ? 'start' : i === rows.length - 1 ? 'end' : 'middle'}>
              {shortDay(r.date)}
            </text>
          ) : null,
        )}
        <path d={path('logins')} className="aa-line aa-line--logins" />
        <path d={path('signups')} className="aa-line aa-line--signups" />
        {active && (
          <g>
            <line x1={x(hover)} x2={x(hover)} y1={pad.t} y2={H - pad.b} className="aa-cursor" />
            <circle cx={x(hover)} cy={y(active.logins)} r="4" className="aa-dot aa-dot--logins" />
            <circle cx={x(hover)} cy={y(active.signups)} r="4" className="aa-dot aa-dot--signups" />
          </g>
        )}
      </svg>
    </div>
  );
}

/** Monthly new users (last 12 months). */
function BarChart({ rows }) {
  const [boxRef, W] = useChartWidth();
  const H = W < 480 ? 170 : 190;
  const narrow = W < 480;
  const pad = { l: 8, r: 8, t: 18, b: 24 };
  const max = Math.max(1, ...rows.map((r) => r.signups));
  const slot = (W - pad.l - pad.r) / rows.length;
  const bw = Math.min(34, slot * 0.62);
  const h = (v) => ((H - pad.t - pad.b) * v) / max;
  return (
    <div className="aa-chart" ref={boxRef}>
      <svg viewBox={`0 0 ${W} ${H}`} className="aa-svg" role="img" aria-label="New users per month">
        <line x1={pad.l} x2={W - pad.r} y1={H - pad.b} y2={H - pad.b} className="aa-grid" />
        {rows.map((r, i) => {
          const cx = pad.l + slot * i + slot / 2;
          const top = H - pad.b - h(r.signups);
          return (
            <g key={r.month}>
              <title>{`${shortMonth(r.month)}: ${r.signups} new (${r.guests} guests)`}</title>
              <rect x={cx - bw / 2} y={top} width={bw} height={Math.max(0, h(r.signups))} rx="4" className="aa-bar" />
              {r.signups > 0 && (
                <text x={cx} y={top - 5} className="aa-axis aa-axis--strong" textAnchor="middle">
                  {r.signups}
                </text>
              )}
              {(!narrow || i % 2 === rows.length % 2 || i === rows.length - 1) && (
                <text x={cx} y={H - 7} className="aa-axis" textAnchor="middle">
                  {shortMonth(r.month)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

/* --------------------------------------------------------------------- Users */

export function UsersTab() {
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const [type, setType] = useState('');
  const [blockedOnly, setBlockedOnly] = useState(false);
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState(null);

  // Search as you type, lightly debounced.
  useEffect(() => {
    const id = setTimeout(() => {
      setQuery(q.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(id);
  }, [q]);

  const { data: raw, error, loading, reload } = useAdminFetch(
    () => api.adminAnalytics.users({ page, q: query, type, blocked: blockedOnly ? 'true' : '', limit: 25 }),
    [page, query, type, blockedOnly],
  );
  // Coerce at the edge: a partial/junk payload renders safe rows, never
  // a crash, a React child object, or a path-like id (see adminUserRows).
  const data = adminUsersPage(raw);

  // "Live": refresh every 30 s while the tab is visible, so Last login /
  // Last active stay in sync with what users are actually doing.
  useEffect(() => {
    return pollWhenVisible(reload, 30000);
  }, [reload]);

  async function exportCsv() {
    setExporting(true);
    setExportError(null);
    try {
      const blob = await api.adminAnalytics.exportCsv();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `b0ss-users-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (failure) {
      setExportError(failure);
    } finally {
      setExporting(false);
    }
  }

  if (openId) return <UserDetail id={openId} onBack={() => setOpenId(null)} />;

  return (
    <section className="admin-card aa-users" aria-label="Users">
      <div className="aa-toolbar">
        <label className="aa-search">
          <Icon name="search" size={15} />
          <span className="visually-hidden">Search users</span>
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name or email" maxLength={80} />
        </label>
        <div className="admin-seg" role="tablist" onKeyDown={handleTabListKeyDown} aria-label="Account type">
          {[
            ['', 'All'],
            ['google', 'Google'],
            ['email', 'Email'],
            ['guest', 'Guests'],
          ].map(([value, label]) => (
            <button
              key={value || 'all'}
              type="button"
              role="tab"
              aria-selected={type === value}
              className={type === value ? 'is-active' : ''}
              onClick={() => {
                setType(value);
                setPage(1);
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <label className="aa-blocked-toggle">
          <input
            type="checkbox"
            checked={blockedOnly}
            onChange={(e) => {
              setBlockedOnly(e.target.checked);
              setPage(1);
            }}
          />
          Blocked only
        </label>
        <Button size="sm" icon={<Icon name="download" size={15} />} isLoading={exporting} onClick={exportCsv}>
          Export CSV
        </Button>
        <span className="aa-live">Live</span>
      </div>
      {exportError && <ErrorLine error={exportError} />}
      {error && <ErrorLine error={error} />}

      {data && data.items.length === 0 ? (
        <p className="aa-empty">{query || type ? 'No users match.' : 'No users yet.'}</p>
      ) : (
        <div className="aa-table" role="table" aria-label="Users" aria-busy={loading}>
          <div className="aa-row aa-row--head" role="row">
            <span role="columnheader">User</span>
            <span role="columnheader">Type</span>
            <span role="columnheader">Joined</span>
            <span role="columnheader">Last login</span>
            <span role="columnheader">Last active</span>
            <span role="columnheader" className="aa-num">Logins</span>
            <span role="columnheader" className="aa-num">Messages</span>
            <span role="columnheader" className="aa-num">Hunts</span>
          </div>
          {(data?.items ?? []).map((u) => (
            <button key={u.key} type="button" className="aa-row aa-row--user" role="row" disabled={!u.canOpen} onClick={() => setOpenId(u.id)}>
              <span className="aa-user" role="cell">
                <Avatar name={u.name} src={u.avatarUrl} size={30} />
                <span className="aa-user__text">
                  <span className="aa-user__name">
                    {u.name}
                    {u.blocked && <span className="aa-pill aa-pill--blocked">Blocked</span>}
                  </span>
                  <span className="aa-user__email">
                    {u.email ?? u.googleEmail ?? 'No email (guest)'}
                    {u.accountsOnDevice > 1 ? ` · ${u.accountsOnDevice} on this device` : ''}
                  </span>
                </span>
              </span>
              <span role="cell" data-label="Type">
                <span className={`aa-pill aa-pill--${u.type}`}>{TYPE_LABEL[u.type] ?? 'Unknown'}</span>
              </span>
              <span role="cell" data-label="Joined">{formatDate(u.createdAt)}</span>
              <span role="cell" data-label="Last login" title={exactDateTime(u.lastLoginAt)}>{relative(u.lastLoginAt)}</span>
              <span role="cell" data-label="Last active" title={exactDateTime(u.lastActiveAt)}>{relative(u.lastActiveAt)}</span>
              <span role="cell" data-label="Logins" className="aa-num">{fmt(u.loginCount)}</span>
              <span role="cell" data-label="Messages" className="aa-num">{fmt(u.messageCount)}</span>
              <span role="cell" data-label="Hunts" className="aa-num">{fmt(u.huntCount)}</span>
            </button>
          ))}
        </div>
      )}

      {data && data.pages > 1 && <Pager page={data.page} pages={data.pages} total={data.total} onPage={setPage} />}
    </section>
  );
}

function Pager({ page, pages, total, onPage }) {
  return (
    <div className="aa-pager">
      <span>
        Page {page} of {pages} · {fmt(total)} total
      </span>
      <div>
        <Button size="sm" variant="ghost" disabled={page <= 1} onClick={() => onPage(page - 1)}>
          Previous
        </Button>
        <Button size="sm" variant="ghost" disabled={page >= pages} onClick={() => onPage(page + 1)}>
          Next
        </Button>
      </div>
    </div>
  );
}

export function UserDetail({ id, onBack, initialData = null }) {
  const fetched = useAdminFetch(() => api.adminAnalytics.user(id), [id]);
  // initialData is the SSR/test path (same pattern as HealthTab): the live
  // fetch still runs in the browser and reload() refreshes after an action.
  const data = adminUserDetail(initialData ?? fetched.data);
  const error = initialData ? null : fetched.error;
  const { reload } = fetched;
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState(null);
  const [selected, setSelected] = useState(new Set());
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [grantAmount, setGrantAmount] = useState('');
  const [grantBusy, setGrantBusy] = useState(false);
  const [grantDone, setGrantDone] = useState(null);
  const u = data?.user;
  const deviceAccounts = data?.deviceAccounts ?? [];

  const grant = async () => {
    const amount = Math.floor(Number(grantAmount));
    if (!Number.isInteger(amount) || amount < 1 || amount > 10_000_000) {
      setActionError({ message: 'Enter a whole number of tokens between 1 and 10,000,000.' });
      return;
    }
    setGrantBusy(true);
    setActionError(null);
    setGrantDone(null);
    try {
      const out = await api.adminAnalytics.grantTokens(id, amount);
      const balance = typeof out?.credits === 'number' && Number.isFinite(out.credits) ? out.credits : u?.credits;
      setGrantDone(`${fmt(amount)} tokens granted — new balance ${fmt(balance)} tokens.`);
      setGrantAmount('');
      reload();
    } catch (failure) {
      setActionError(failure);
    } finally {
      setGrantBusy(false);
    }
  };

  const toggleBlock = async () => {
    setBusy(true);
    setActionError(null);
    try {
      if (u.blocked) await api.adminAnalytics.unblockUser(id);
      else await api.adminAnalytics.blockUser(id);
      reload();
    } catch (failure) {
      setActionError(failure);
    } finally {
      setBusy(false);
    }
  };

  const removeSelected = async () => {
    const ids = [...selected];
    setBusy(true);
    setActionError(null);
    try {
      const out = await api.adminAnalytics.bulkDeleteUsers(ids);
      setSelected(new Set());
      setConfirmDelete(false);
      const deleted = typeof out?.deleted === 'number' && Number.isFinite(out.deleted) ? out.deleted : 0;
      const skipped = Array.isArray(out?.skipped) ? out.skipped.length : 0;
      if (deleted) reload();
      if (skipped) setActionError({ message: `${deleted} removed, ${skipped} skipped (admin or own account).` });
    } catch (failure) {
      setActionError(failure);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="admin-card aa-detail" aria-label="User details">
      <button type="button" className="admin__back aa-detail__back" onClick={onBack}>
        <Icon name="chevronLeft" size={16} /> All users
      </button>
      {error && <ErrorLine error={error} />}
      {actionError && <ErrorLine error={actionError} />}
      {u && (
        <>
          <div className="aa-detail__head">
            <Avatar name={u.name} src={u.avatarUrl} size={52} />
            <div>
              <h2 className="aa-detail__name">{u.name}</h2>
              <p className="aa-detail__email">{u.email ?? u.googleEmail ?? 'Guest (no email)'}</p>
            </div>
            <span className={`aa-pill aa-pill--${u.type}`}>{TYPE_LABEL[u.type] ?? 'Unknown'}</span>
            {u.blocked && <span className="aa-pill aa-pill--blocked">Blocked</span>}
          </div>
          {u.blocked && (
            <p className="aa-detail__blocked" role="status">
              {blockedNotice(u, u.blockedAt ? formatDate(u.blockedAt) : '')}
            </p>
          )}
          <div className="aa-detail__actions">
            <Button variant={u.blocked ? 'primary' : 'secondary'} size="sm" isLoading={busy} onClick={toggleBlock}>
              {u.blocked ? 'Approve (unblock)' : 'Block user'}
            </Button>
          </div>
          <div className="aa-detail__actions aa-grant">
            <label className="aa-field aa-grant__field">
              Grant tokens
              <input
                type="number"
                min="1"
                max="10000000"
                step="1"
                inputMode="numeric"
                placeholder="e.g. 100000"
                value={grantAmount}
                onChange={(e) => setGrantAmount(e.target.value)}
                disabled={grantBusy}
              />
            </label>
            <Button variant="primary" size="sm" isLoading={grantBusy} onClick={grant} disabled={!grantAmount}>
              Grant tokens
            </Button>
            {grantDone && <span role="status">{grantDone}</span>}
          </div>
          <dl className="admin-facts aa-detail__facts">
            <div>
              <dt>Token balance</dt>
              <dd>{fmt(u.credits)} tokens</dd>
            </div>
            <div>
              <dt>Joined</dt>
              <dd>{formatDate(u.createdAt)}</dd>
            </div>
            <div>
              <dt>Last login</dt>
              <dd title={relative(u.lastLoginAt)}>{exactDateTime(u.lastLoginAt)}</dd>
            </div>
            <div>
              <dt>Last active</dt>
              <dd title={relative(u.lastActiveAt)}>{exactDateTime(u.lastActiveAt)}</dd>
            </div>
            <div>
              <dt>Logins</dt>
              <dd>{fmt(u.loginCount)}</dd>
            </div>
            <div>
              <dt>Messages</dt>
              <dd>{fmt(u.messageCount)}</dd>
            </div>
            <div>
              <dt>Hunts</dt>
              <dd>{fmt(u.huntCount)}</dd>
            </div>
          </dl>
          {deviceAccounts.length > 1 && (
            <>
              <h3 className="aa-card-title">Same device ({deviceAccounts.length} accounts)</h3>
              <ul className="aa-device-list">
                {deviceAccounts.map((d) => (
                  <li key={d.key}>
                    <label>
                      <input
                        type="checkbox"
                        checked={selected.has(d.id)}
                        disabled={d.id === id || !d.canSelect}
                        onChange={(e) => {
                          setSelected((prev) => {
                            const next = new Set(prev);
                            if (e.target.checked) next.add(d.id);
                            else next.delete(d.id);
                            return next;
                          });
                        }}
                      />
                      <span>
                        {d.name} · {d.email ?? 'Guest'}
                        {d.blocked ? ' · Blocked' : ''}
                        {d.id === id ? ' · this account' : ''}
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
              {selected.size > 0 &&
                (confirmDelete ? (
                  <div className="aa-detail__actions">
                    <span>Remove {selected.size} account{selected.size === 1 ? '' : 's'} for good? Their hunts, files and memories go too.</span>
                    <Button variant="danger" size="sm" isLoading={busy} onClick={removeSelected}>
                      Yes, remove
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(false)}>
                      Cancel
                    </Button>
                  </div>
                ) : (
                  <div className="aa-detail__actions">
                    <Button variant="secondary" size="sm" disabled={busy} onClick={() => setConfirmDelete(true)}>
                      Remove selected ({selected.size})
                    </Button>
                  </div>
                ))}
            </>
          )}
          <h3 className="aa-card-title">Activity</h3>
          <Timeline items={data.activity} empty="No activity recorded yet." />
        </>
      )}
    </section>
  );
}

function Timeline({ items, empty, showUser = false }) {
  if (!items?.length) return <p className="aa-empty">{empty}</p>;
  return (
    <ol className="aa-timeline">
      {items.map((e) => (
        <li key={e.key} className="aa-event">
          <span className={`aa-event__dot aa-event__dot--${e.type}`} aria-hidden="true" />
          <span className="aa-event__what">
            {showUser && <strong className="aa-event__user">{e.userName ?? 'Deleted user'}</strong>}
            {describeEvent(e)}
          </span>
          <span className="aa-event__meta">
            {e.device && <span>{e.device}</span>}
            <time dateTime={e.at ?? undefined} title={e.at ? new Date(e.at).toLocaleString('en-IN') : undefined}>
              {formatDate(e.at, { time: true })}
            </time>
          </span>
        </li>
      ))}
    </ol>
  );
}

/* ------------------------------------------------------------------ Activity */

const LIVE_REFRESH_MS = 15000;

export function ActivityTab() {
  const [type, setType] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [page, setPage] = useState(1);
  const filters = useMemo(() => ({ type, from, to, page }), [type, from, to, page]);
  const { data: raw, error, reload } = useAdminFetch(() => api.adminAnalytics.activity({ ...filters, limit: 50 }), [filters]);
  const data = adminActivityPage(raw);

  // "Live": refresh the first page every few seconds while the tab is visible.
  useEffect(() => {
    if (page !== 1) return undefined;
    return pollWhenVisible(reload, LIVE_REFRESH_MS);
  }, [page, reload]);

  const reset = (fn) => (event) => {
    fn(event.target.value);
    setPage(1);
  };

  return (
    <section className="admin-card aa-activity" aria-label="Activity">
      <div className="aa-toolbar">
        <label className="aa-field">
          <span>Event</span>
          <select value={type} onChange={reset(setType)}>
            <option value="">All events</option>
            {Object.entries(EVENT_LABEL).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="aa-field">
          <span>From</span>
          <input type="date" value={from} max={to || undefined} onChange={reset(setFrom)} />
        </label>
        <label className="aa-field">
          <span>To</span>
          <input type="date" value={to} min={from || undefined} onChange={reset(setTo)} />
        </label>
        {page === 1 && <span className="aa-live">Live</span>}
      </div>
      {error && <ErrorLine error={error} />}
      <Timeline items={data?.items} empty={data ? 'Nothing here for these filters.' : 'Loading…'} showUser />
      {data && data.pages > 1 && <Pager page={data.page} pages={data.pages} total={data.total} onPage={setPage} />}
      <p className="aa-note">Only what happened and when is logged — never message contents. Old entries are deleted automatically (365 days by default, set with ACTIVITY_RETENTION_DAYS).</p>
    </section>
  );
}
