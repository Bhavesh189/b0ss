/*
  Admin -> Feed
  Every disclosed finding the server verified, with a switch to hide one from
  the public Feed. Owners' opt-outs are shown but can't be overridden here.
*/
import { useEffect, useRef, useState } from 'react';
import Toggle from '../../components/Toggle';
import { api } from '../../services';
import { formatShortDate } from '../../utils/date';
import { ErrorLine } from './AdminAnalytics';
import { adminFeedPage } from './adminFeedRows';
import './AdminFeed.css';

export function FeedTab() {
  const [state, setState] = useState({ items: [], loading: true, error: null });
  const [busy, setBusy] = useState(() => new Set());
  const busyRef = useRef(new Set());
  useEffect(() => {
    let active = true;
    api.feed
      .adminList()
      .then((res) => active && setState({ items: adminFeedPage(res).items, loading: false, error: null }))
      .catch((error) => active && setState({ items: [], loading: false, error }));
    return () => {
      active = false;
    };
  }, []);

  const setHidden = async (item, hidden) => {
    // One in-flight toggle per finding: a double flip must not race the
    // optimistic state against the server's answer.
    if (!item.canToggle || busyRef.current.has(item.id)) return;
    busyRef.current.add(item.id);
    setBusy(new Set(busyRef.current));
    setState((s) => ({ ...s, error: null, items: s.items.map((it) => (it.id === item.id ? { ...it, hiddenByAdmin: hidden } : it)) }));
    try {
      await api.feed.adminSetHidden(item.id, hidden);
    } catch (error) {
      setState((s) => ({ ...s, error, items: s.items.map((it) => (it.id === item.id ? { ...it, hiddenByAdmin: !hidden } : it)) }));
    } finally {
      busyRef.current.delete(item.id);
      setBusy(new Set(busyRef.current));
    }
  };

  if (state.loading) return <p className="admin-feed__empty">Loading…</p>;
  if (!state.items.length) {
    return state.error
      ? <ErrorLine error={state.error} />
      : <p className="admin-feed__empty">No disclosed findings yet.</p>;
  }
  return (
    <>
      {state.error && <ErrorLine error={state.error} />}
      <ul className="admin-feed">
        {state.items.map((item) => {
          const title = item.title || 'Untitled finding';
          const disclosed = item.disclosedAt ? formatShortDate(item.disclosedAt) : '';
          const sub = [
            item.priority,
            item.program,
            disclosed && `disclosed ${disclosed}`,
            item.verifiedLabel,
            item.optedOut && 'owner opted out',
          ].filter(Boolean).join(' · ');
          return (
            <li key={item.key} className="admin-feed__row">
              <span className="admin-feed__main">
                <span className="admin-feed__title">{title}</span>
                {sub && <span className="admin-feed__sub">{sub}</span>}
              </span>
              <Toggle
                checked={!item.hiddenByAdmin}
                onChange={(show) => setHidden(item, !show)}
                label={`Show "${title}" in the Feed`}
                disabled={!item.canToggle || busy.has(item.id)}
              />
            </li>
          );
        })}
      </ul>
    </>
  );
}
