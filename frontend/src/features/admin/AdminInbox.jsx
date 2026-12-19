/*
  Admin -> Inbox
  ---------------------------------------------------------------------------
  Everything users send from Settings -> Help & Support ("Send feedback")
  and from "Report an issue" lands here, along with restore-access requests
  filed automatically when an account is blocked. Each item can be marked
  read or resolved. Admin-only on the server (GET/PATCH /admin/inbox).
*/
import { useCallback, useEffect, useState } from 'react';
import Avatar from '../../components/Avatar';
import Button from '../../components/Button';
import { api } from '../../services';
import { formatRelativeDate } from '../../utils/date';
import { safeMailtoUrl } from '../../utils/url';
import { ErrorLine } from './AdminAnalytics';
import './AdminInbox.css';
import { handleTabListKeyDown } from '../../utils/tabKeys';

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

export function InboxTab() {
  const [type, setType] = useState('all');
  const [status, setStatus] = useState('open');
  const [state, setState] = useState({ items: [], nextCursor: null, counts: null, loading: true, error: null });
  const [openId, setOpenId] = useState(null);

  const load = useCallback(
    async (cursor) => {
      setState((s) => ({ ...s, loading: true, error: null }));
      try {
        const page = await api.adminInbox.list({ type, status, cursor, limit: 30 });
        setState((s) => ({
          items: cursor ? [...s.items, ...page.items] : page.items,
          nextCursor: page.nextCursor ?? null,
          counts: page.counts ?? s.counts,
          loading: false,
          error: null,
        }));
      } catch (error) {
        setState((s) => ({ ...s, loading: false, error }));
      }
    },
    [type, status],
  );

  useEffect(() => {
    load(null);
  }, [load]);

  const setItemStatus = async (item, next) => {
    // Optimistic: move it in the list right away, refetch counts after
    setState((s) => ({ ...s, items: s.items.map((it) => (it.id === item.id ? { ...it, status: next } : it)) }));
    try {
      await api.adminInbox.update(item.type, item.id, { status: next });
      load(null);
    } catch (error) {
      setState((s) => ({ ...s, error }));
    }
  };

  const toggle = (item) => {
    const opening = openId !== item.id;
    setOpenId(opening ? item.id : null);
    if (opening && item.status === 'open') setItemStatus(item, 'read');
  };

  return (
    <section className="admin-card inbox" aria-label="Inbox">
      <div className="inbox__filters">
        <div className="admin-seg" role="tablist" onKeyDown={handleTabListKeyDown} aria-label="Status">
          {STATUSES.map((s) => (
            <button key={s.id} type="button" role="tab" aria-selected={status === s.id} className={status === s.id ? 'is-active' : ''} onClick={() => setStatus(s.id)}>
              {s.label}
              {state.counts && s.id !== 'all' && <span className="inbox__count">{state.counts[s.id] ?? 0}</span>}
            </button>
          ))}
        </div>
        <div className="admin-seg" role="tablist" onKeyDown={handleTabListKeyDown} aria-label="Type">
          {TYPES.map((t) => (
            <button key={t.id} type="button" role="tab" aria-selected={type === t.id} className={type === t.id ? 'is-active' : ''} onClick={() => setType(t.id)}>
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {state.error && <ErrorLine error={state.error} />}

      {!state.loading && state.items.length === 0 && !state.error && <p className="inbox__empty">Nothing here. New feedback and issue reports show up as they arrive.</p>}

      <ul className="inbox__list">
        {state.items.map((item) => (
          <li key={`${item.type}-${item.id}`} className={`inbox-item inbox-item--${item.status}`}>
            <button type="button" className="inbox-item__head" onClick={() => toggle(item)} aria-expanded={openId === item.id}>
              <Avatar name={item.user?.name || '?'} src={item.user?.avatarUrl} size={32} />
              <span className="inbox-item__main">
                <span className="inbox-item__top">
                  <span className={`inbox-tag inbox-tag--${item.type}`}>{item.type === 'issue' ? 'Issue' : item.type === 'abuse' ? 'Restore request' : 'Feedback'}</span>
                  <span className="inbox-item__who">{item.user?.name || 'Deleted account'}</span>
                  <span className="inbox-item__when">{formatRelativeDate(item.createdAt)}</span>
                </span>
                <span className="inbox-item__title">{item.title || item.message}</span>
              </span>
              {item.status === 'open' && <span className="inbox-item__dot" aria-label="Unread" />}
            </button>

            {openId === item.id && (
              <div className="inbox-item__body">
                {item.user?.email && <p className="inbox-item__email">{item.user.email}</p>}
                {item.title && <p className="inbox-item__text">{item.message}</p>}
                {!item.title && <p className="inbox-item__text">{item.message}</p>}
                {item.type === 'abuse' && (
                  <p className="inbox-item__meta">
                    {item.accountsOnDevice > 1 ? `${item.accountsOnDevice} accounts from the same device. ` : ''}
                    Unblock or remove the account from Admin → Users. Resolving this request does not unblock it.
                  </p>
                )}
                {item.rating != null && <p className="inbox-item__meta">Rating: {item.rating} / 5</p>}
                {item.diagnostics && (
                  <dl className="inbox-item__diag">
                    {Object.entries(item.diagnostics).map(([key, value]) => (
                      <div key={key}>
                        <dt>{key}</dt>
                        <dd>{String(value)}</dd>
                      </div>
                    ))}
                  </dl>
                )}
                <div className="inbox-item__actions">
                  {item.status !== 'resolved' ? (
                    <Button size="sm" variant="primary" onClick={() => setItemStatus(item, 'resolved')}>
                      Mark resolved
                    </Button>
                  ) : (
                    <Button size="sm" variant="secondary" onClick={() => setItemStatus(item, 'open')}>
                      Reopen
                    </Button>
                  )}
                  {item.status === 'read' && (
                    <Button size="sm" variant="ghost" onClick={() => setItemStatus(item, 'open')}>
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

      {state.nextCursor && (
        <Button variant="secondary" onClick={() => load(state.nextCursor)} disabled={state.loading}>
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
