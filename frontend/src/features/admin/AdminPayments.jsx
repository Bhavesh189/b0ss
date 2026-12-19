/*
  Admin -> Payments (manual UPI, no gateway)
  ---------------------------------------------------------------------------
  Users pay B0SS's UPI ID by QR and submit the 12-digit UPI transaction ID
  (UTR). Each one waits here as Pending. Open your bank / UPI app, find a
  credit with that UTR and amount, then:
    Approve -> the pack's tokens are added once and the user is told
    Reject  -> nothing is added; the user is asked to contact Support
  Every decision is saved with who made it and when (Approved / Rejected tabs).
*/
import { useCallback, useEffect, useRef, useState } from 'react';
import Avatar from '../../components/Avatar';
import Button from '../../components/Button';
import { api } from '../../services';
import { formatRelativeDate } from '../../utils/date';

/** "3 Dec 2026, 3:58 pm" in India time, whatever the admin's device clock says. */
const formatIst = (iso) =>
  new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
import { formatMoney, formatTokens } from '../../utils/tokens';
import { ErrorLine } from './AdminAnalytics';
import { appendPaymentPage, paymentPage } from './paymentRows';
import './AdminInbox.css';
import './AdminPayments.css';
import { handleTabListKeyDown } from '../../utils/tabKeys';

const STATUSES = [
  { id: 'pending', label: 'Pending' },
  { id: 'approved', label: 'Approved' },
  { id: 'rejected', label: 'Rejected' },
  { id: 'all', label: 'All' },
];

export function PaymentsTab() {
  const [status, setStatus] = useState('pending');
  const [state, setState] = useState({ items: [], nextCursor: null, counts: null, loading: true, error: null });
  const [busy, setBusy] = useState(null);
  const busyRef = useRef(null);
  const loadSeq = useRef(0);
  const [query, setQuery] = useState('');
  const [q, setQ] = useState(''); // debounced search term sent to the server

  useEffect(() => {
    const id = setTimeout(() => setQ(query.trim()), 300);
    return () => clearTimeout(id);
  }, [query]);

  const load = useCallback(
    async (cursor) => {
      // A slow load landing after a tab/search change must not paint
      // the previous filter's payments (with live Approve buttons).
      const seq = ++loadSeq.current;
      setState((s) => ({ ...s, loading: true, error: null }));
      try {
        const data = await api.adminPayments.list({ status, q, cursor, limit: 30 });
        if (seq !== loadSeq.current) return;
        setState((s) => {
          const page = cursor ? appendPaymentPage(s.items, data) : paymentPage(data);
          return { items: page.items, nextCursor: page.nextCursor, counts: page.counts ?? s.counts, loading: false, error: null };
        });
      } catch (error) {
        if (seq !== loadSeq.current) return;
        setState((s) => ({ ...s, loading: false, error }));
      }
    },
    [status, q],
  );

  useEffect(() => {
    load(null);
  }, [load]);

  const decide = async (item, decision) => {
    // Approve credits tokens: one decision at a time, and only on a
    // coerced pending row with a usable id.
    if (!item.canDecide || busyRef.current) return;
    if (decision === 'reject' && !window.confirm(`Reject ${item.paymentId || 'this payment'} (${formatMoney(item.amount)} from ${item.user?.name || 'this user'})? No tokens will be added.`)) return;
    busyRef.current = item.id;
    setBusy(item.id);
    try {
      if (decision === 'approve') await api.adminPayments.approve(item.id);
      else await api.adminPayments.reject(item.id);
      await load(null);
    } catch (error) {
      setState((s) => ({ ...s, error }));
      load(null);
    } finally {
      busyRef.current = null;
      setBusy(null);
    }
  };

  return (
    <section className="admin-card inbox payments" aria-label="Payments">
      <p className="payments__hint">Check your bank or UPI app for a credit with the same Payment ID (in the UPI note), UTR and amount before approving. Approving adds the tokens immediately.</p>
      <div className="inbox__filters">
        <div className="admin-seg" role="tablist" onKeyDown={handleTabListKeyDown} aria-label="Status">
          {STATUSES.map((s) => (
            <button key={s.id} type="button" role="tab" aria-selected={status === s.id} className={status === s.id ? 'is-active' : ''} onClick={() => setStatus(s.id)}>
              {s.label}
              {state.counts?.[s.id] != null && <span className="inbox__count">{state.counts[s.id]}</span>}
            </button>
          ))}
        </div>
        <label className="payments__search">
          <span className="visually-hidden">Search payments</span>
          <input type="search" placeholder="Search Payment ID, UTR, email or account ID" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
      </div>
      {q && <p className="payments__hint">Showing every status matching “{q}”.</p>}

      {state.error && <ErrorLine error={state.error} />}
      {!state.loading && state.items.length === 0 && !state.error && (
        <p className="inbox__empty">{q ? 'No payment matches that search.' : status === 'pending' ? 'No payments waiting. New ones show up here after a user submits their UPI transaction ID.' : 'Nothing here yet.'}</p>
      )}

      <ul className="inbox__list">
        {state.items.map((item) => (
          <li key={item.key} className="payment-row">
            <Avatar name={item.user?.name || '?'} src={item.user?.avatarUrl} size={32} />
            <div className="payment-row__main">
              <div className="payment-row__top">
                <span className="payment-row__who">{item.user?.name || (item.user ? 'Unknown account' : 'Deleted account')}</span>
                {item.user?.email && <span className="payment-row__email">{item.user.email}</span>}
                <span className={`payment-tag payment-tag--${item.status}`}>{item.label}</span>
              </div>
              <dl className="payment-row__facts">
                <div><dt>Payment ID</dt><dd><code className="payment-row__pid">{item.paymentId || '—'}</code></dd></div>
                <div><dt>UTR</dt><dd><code>{item.utr || '—'}</code></dd></div>
                <div><dt>Amount</dt><dd className="payment-row__amount">{formatMoney(item.amount)}</dd></div>
                <div><dt>Pack</dt><dd>{item.packName || '—'} · {formatTokens(item.tokens)} tokens</dd></div>
                <div><dt>Submitted (IST)</dt><dd>{item.submittedAt ? formatIst(item.submittedAt) : '—'}</dd></div>
                <div><dt>Account ID</dt><dd><code>{item.user?.id || '—'}</code></dd></div>
                {item.reviewedBy && <div><dt>Reviewed</dt><dd>{item.reviewedBy}{item.reviewedAt ? `, ${formatRelativeDate(item.reviewedAt)}` : ''}</dd></div>}
              </dl>
            </div>
            {item.canDecide && (
              <div className="payment-row__actions">
                <Button size="sm" variant="primary" onClick={() => decide(item, 'approve')} isLoading={busy === item.id} disabled={Boolean(busy)}>
                  Approve
                </Button>
                <Button size="sm" variant="secondary" onClick={() => decide(item, 'reject')} disabled={Boolean(busy)}>
                  Reject
                </Button>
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
