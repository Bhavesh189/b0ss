/*
  Admin -> Inbox
  ---------------------------------------------------------------------------
  Everything users send from Settings -> Help & Support ("Send feedback")
  and from "Report an issue" lands here, along with restore-access requests
  filed automatically when an account is blocked. Each item can be marked
  read or resolved. Admin-only on the server (GET/PATCH /admin/inbox).
*/
import { useCallback, useEffect, useRef, useState } from 'react';
import Avatar from '../../components/Avatar';
import Button from '../../components/Button';
import SupportReference from '../../components/SupportReference';
import { useAuth } from '../../context/AuthContext';
import { api } from '../../services';
import { formatRelativeDate } from '../../utils/date';
import { safeMailtoUrl } from '../../utils/url';
import { ErrorLine } from './AdminAnalytics';
import './AdminInbox.css';
import Icon from '../../components/Icon';
import Spinner from '../../components/Spinner';
import { accessDenied, applyStatus, inboxKey, inboxRow, appendPage, matchesMessage } from './inboxState';

const TYPES = [
  { id: 'all', label: 'All' },
  { id: 'issue', label: 'Issues' },
  { id: 'feedback', label: 'Feedback' },
  { id: 'abuse', label: 'Restore requests' },
];
const STATUSES = [
  { id: 'open', label: 'Open' },
  { id: 'read', label: 'Read' },
  { id: 'resolved', label: 'Resolved' },
  { id: 'all', label: 'All' },
];

const emptyInbox = { items: [], nextCursor: null, counts: null, loading: true, error: null };

export function InboxTab() {
  const { user } = useAuth();
  return <SupportInbox key={user?.id} />;
}

function SupportInbox() {
  const [type, setType] = useState('all');
  const [status, setStatus] = useState('open');
  const [state, setState] = useState(emptyInbox);
  const [openId, setOpenId] = useState(null);
  const [saving, setSaving] = useState(null);
  const [search, setSearch] = useState('');
  const requestId = useRef(0);
  const title = useRef(null);
  const list = useRef(null);
  const searchInput = useRef(null);
  const clearSearch = () => {
    setSearch('');
    searchInput.current.focus({ preventScroll: true });
  };
  const busy = state.loading || Boolean(saving);

  const load = useCallback(async (cursor, refresh = false) => {
    const request = ++requestId.current;
    if (!cursor && !refresh) setOpenId(null);
    setState((s) => cursor || refresh ? { ...s, loading: true, error: null } : emptyInbox);
    try {
      const page = await api.adminInbox.list({ type, status, cursor, limit: 30 });
      if (request === requestId.current) {
        if (!cursor) setOpenId(null);
        setState((s) => appendPage(cursor ? s : emptyInbox, page));
      }
    } catch (error) {
      if (request !== requestId.current) return;
      const denied = accessDenied(error);
      if (denied) setOpenId(null);
      setState((s) => ({
        ...(denied ? emptyInbox : s), loading: false, error,
        failedLoad: { cursor: denied ? null : cursor },
      }));
    }
  }, [type, status]);

  useEffect(() => {
    load(null);
    return () => { requestId.current += 1; };
  }, [load]);

  const closeFilteredRow = () => {
    const current = list.current?.querySelector('[aria-expanded="true"]')?.closest('li');
    // A disabled save button can return focus to body. Leave it alone if the
    // reader has moved elsewhere while waiting for the server.
    if (current && (document.activeElement === document.body || current.contains(document.activeElement))) {
      const neighbour = current.nextElementSibling ?? current.previousElementSibling;
      (neighbour?.querySelector('.inbox-item__head') ?? title.current)?.focus({ preventScroll: true });
    }
    setOpenId(null);
  };

  const setItemStatus = async (item, next, keepOpen = false) => {
    // A torn row (no real id) stays readable but never hits the route.
    if (busy || !item.canAct) return;
    setSaving(inboxKey(item));
    setState((s) => ({ ...s, error: null, failedLoad: null }));
    try {
      const saved = inboxRow(await api.adminInbox.update(item.type, item.id, { status: next }));
      setState((s) => applyStatus(s, saved));
      if (!keepOpen && status !== 'all' && saved?.status !== status) closeFilteredRow();
    } catch (error) {
      if (accessDenied(error)) {
        setOpenId(null);
        setState({ ...emptyInbox, error, loading: false, failedLoad: { cursor: null } });
      } else {
        setState((s) => ({ ...s, error }));
      }
    } finally {
      setSaving(null);
    }
  };

  const toggle = (item) => {
    if (busy) return;
    const key = inboxKey(item);
    const opening = openId !== key;
    if (!opening && status !== 'all' && item.status !== status) {
      closeFilteredRow();
      return;
    }
    setOpenId(opening ? key : null);
    if (opening && item.status === 'open') setItemStatus(item, 'read', true);
  };

  // Keep an auto-read row visible under Open while its details are expanded.
  const visible = state.items.filter((item) =>
    (status === 'all' || item.status === status || inboxKey(item) === openId)
      && matchesMessage(item, search));
  const filtering = Boolean(search.trim());

  return (
    <section className="admin-card inbox" aria-label="Inbox">
      <header className="inbox__heading">
        <h2 ref={title} tabIndex={-1}>Support inbox</h2>
        <div className="inbox__search" role="search">
          <Icon name="search" size={17} />
          <input ref={searchInput} type="search" autoComplete="off" maxLength={120} value={search}
            aria-label="Search loaded messages" placeholder="Search loaded messages"
            onKeyDown={(event) => { if (event.key === 'Escape') clearSearch(); }}
            onChange={(event) => setSearch(event.target.value)} />
          {search && <button type="button" onClick={clearSearch} aria-label="Clear search"><Icon name="close" size={16} /></button>}
        </div>
      </header>
      <div className="inbox__filters">
        <div className="inbox__statuses" role="group" aria-label="Status">
          {STATUSES.map((s) => (
            <button key={s.id} type="button" aria-pressed={status === s.id} disabled={Boolean(saving)}
              onClick={() => setStatus(s.id)}>
              {s.label}
              {state.counts && s.id !== 'all' && <span className="inbox__count">{state.counts[s.id] ?? 0}</span>}
            </button>
          ))}
        </div>
        <div className="inbox__tools">
          <select aria-label="Message type" value={type} disabled={Boolean(saving)} onChange={(event) => setType(event.target.value)}>
            {TYPES.map((t) => <option key={t.id} value={t.id}>{t.id === 'all' ? 'All types' : t.label}</option>)}
          </select>
          <button type="button" aria-label="Refresh inbox" title="Refresh inbox" disabled={busy} onClick={() => load(null, true)}>
            <Icon name="refresh" size={16} />
          </button>
        </div>
      </div>

      {state.error && <div className="inbox__error" role="alert">
        <div>
          <ErrorLine error={state.error} />
          {state.failedLoad && state.items.length > 0 && <p>Showing previously loaded messages.</p>}
        </div>
        {state.failedLoad && (
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => load(state.failedLoad.cursor, true)}>Try again</Button>
        )}
      </div>}
      {!state.loading && visible.length === 0 && !state.error && (
        <div role="status" className="inbox__empty">
          <Icon name="inbox" size={24} />
          <strong>{filtering ? 'No matches in loaded messages' : state.nextCursor ? 'More messages are available' : status === 'open' ? 'No open messages' : 'No messages in this view'}</strong>
          {filtering && <Button size="sm" variant="secondary" onClick={clearSearch}>Clear search</Button>}
        </div>
      )}

      <ul ref={list} className="inbox__list" aria-busy={busy}>
        {visible.map((item) => (
          <li key={inboxKey(item)} className={`inbox-item inbox-item--${item.status}`}>
            <button type="button" className="inbox-item__head" aria-disabled={busy} onClick={() => toggle(item)} aria-expanded={openId === inboxKey(item)}>
              <Avatar name={item.user?.name || '?'} src={item.user?.avatarUrl} size={38} />
              <span className="inbox-item__main">
                <span className="inbox-item__top">
                  <span className="inbox-item__who">{item.user?.name || 'Deleted account'}</span>
                  <span className={`inbox-tag inbox-tag--${item.type}`}>{item.type === 'issue' ? 'Issue' : item.type === 'abuse' ? 'Restore request' : 'Feedback'}</span>
                  <span className="inbox-item__when">{formatRelativeDate(item.createdAt)}</span>
                </span>
                {(item.title || openId !== inboxKey(item)) && (
                  <span className="inbox-item__title">{item.title || item.message}</span>
                )}
              </span>
              {saving === inboxKey(item) ? <Spinner size={15} label="Saving" /> : (
                <span className={`inbox-state inbox-state--${item.status}`}>{item.status}</span>
              )}
              <Icon name={openId === inboxKey(item) ? 'chevronDown' : 'chevronRight'} size={16} />
            </button>

            {openId === inboxKey(item) && (
              <div className="inbox-item__body">
                {item.user?.email && <p className="inbox-item__email">{item.user.email}</p>}
                <p className="inbox-item__text">{item.message}</p>
                <SupportReference id={item.id} />
                {item.type === 'abuse' && (
                  <p className="inbox-item__meta">
                    {item.accountsOnDevice > 1 ? `${item.accountsOnDevice} accounts from the same device. ` : ''}
                    Unblock or remove the account from Admin → Users. Resolving this request does not unblock it.
                  </p>
                )}
                {item.rating != null && (
                  <div className="inbox-stars" role="img" aria-label={`Rating ${item.rating} out of 5`}>
                    {[1, 2, 3, 4, 5].map((n) => <Icon key={n} name="star" size={15} className={item.rating >= n ? 'is-rated' : ''} />)}
                  </div>
                )}
                {item.diagnostics && (
                  <details className="inbox-details"><summary>Diagnostics</summary>
                    <dl className="inbox-item__diag">
                    {item.diagnostics.map((entry) => (
                      <div key={entry.key}>
                        <dt>{entry.key}</dt>
                        <dd>{entry.value}</dd>
                      </div>
                    ))}
                    </dl>
                  </details>
                )}
                <div className="inbox-item__actions">
                  {item.status !== 'resolved' ? (
                    <Button size="sm" disabled={busy || !item.canAct} variant="primary" onClick={() => setItemStatus(item, 'resolved')}>
                      Mark resolved
                    </Button>
                  ) : (
                    <Button size="sm" disabled={busy || !item.canAct} variant="secondary" onClick={() => setItemStatus(item, 'open')}>
                      Reopen
                    </Button>
                  )}
                  {item.status === 'read' && (
                    <Button size="sm" disabled={busy || !item.canAct} variant="ghost" onClick={() => setItemStatus(item, 'open')}>
                      Mark unread
                    </Button>
                  )}
                  <ReplyLink item={item} />
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>

      {state.loading && <div className="inbox__loading" role="status"><Spinner size={16} /> Loading messages…</div>}
      {state.nextCursor && !state.failedLoad?.cursor && (
        <Button variant="secondary" onClick={() => load(state.nextCursor)} disabled={busy}>
          Load more
        </Button>
      )}
    </section>
  );
}

// The account email comes from the API and lands inside a mailto href, so
// it goes through safeMailtoUrl: a junk address that would prefill
// bcc/body headers or add recipients simply gets no reply link (the
// address is still shown as text above).
function ReplyLink({ item }) {
  const href = safeMailtoUrl(item.user?.email, `Re: ${item.title || 'your B0SS feedback'}`);
  if (!href) return null;
  return (
    <a className="inbox-item__reply" href={href}>
      Reply by email
    </a>
  );
}
