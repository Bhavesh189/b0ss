import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import BrandMark from '../../components/brand/BrandMark';
import Icon from '../../components/Icon';
import ErrorBoundary from '../../components/ErrorBoundary';
import { ROUTES } from '../../config/app';
import { useAuth } from '../../context/AuthContext';
import { ActivityTab, OverviewTab, UsersTab } from './AdminAnalytics';
import { InboxTab } from './AdminInbox';
import { PaymentsTab } from './AdminPayments';
import { FeedTab } from './AdminFeed';
import { HealthTab, PlatformTab } from './AdminPlatform';
import './AdminPage.css';
import { handleTabListKeyDown } from '../../utils/tabKeys';
import { truncateText } from '../../utils/format';

/*
  /admin — the owner's dashboard. Tabs:
    Overview | Users | Activity   user analytics + usage
    Inbox                         feedback + "Report an issue" from users
    Payments                      manual UPI payments: check the bank, Approve / Reject
    Feed                          hide / show public Feed items
    Platform                      Test / Production mode, limits, who is an admin
    Health                        read-only Oracle server health

  Only admins see it. The check that matters is on the server (every
  /admin/* route answers 403 to anyone else); this page just doesn't render
  for non-admins. There is no server On/Off and nothing laptop-related here
  any more: the server runs non-stop on Oracle; Health only reads.
*/

/** Shown inside a tab that failed to render; the other tabs keep working. */
function TabError({ error, reset }) {
  return (
    <div className="admin-card" role="alert">
      <p className="admin-card__error">
        <Icon name="alert" size={15} /> This tab could not load ({truncateText(error?.message || 'unknown error', 120)}).
      </p>
      <button type="button" className="admin-tab-retry" onClick={reset}>Try again</button>
    </div>
  );
}

const TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'users', label: 'Users' },
  { id: 'activity', label: 'Activity' },
  { id: 'inbox', label: 'Inbox' },
  { id: 'payments', label: 'Payments' },
  { id: 'feed', label: 'Feed' },
  { id: 'platform', label: 'Platform' },
  { id: 'health', label: 'Health' },
];

export default function AdminPage() {
  const { status, user, refreshUser } = useAuth();
  const navigate = useNavigate();
  const [checked, setChecked] = useState(false);

  // Always re-read the account from the server here, so a stale copy can't hide
  // (or show) the panel. Nothing in this page is trusted to the browser anyway.
  useEffect(() => {
    if (status !== 'signed-in') return;
    let active = true;
    Promise.resolve(refreshUser?.()).finally(() => active && setChecked(true));
    return () => {
      active = false;
    };
  }, [status, refreshUser]);

  if (status === 'loading' || (status === 'signed-in' && !checked && !user?.isAdmin)) {
    return (
      <div className="admin admin--center" role="status" aria-busy="true">
        <BrandMark size={44} state="thinking" />
      </div>
    );
  }

  if (status !== 'signed-in' || !user?.isAdmin) {
    return (
      <div className="admin admin--center">
        <BrandMark size={44} />
        <h1 className="admin__lost">Page not found</h1>
        <Link to={ROUTES.home}>Back to B0SS</Link>
      </div>
    );
  }

  return <AdminShell onBack={() => navigate(ROUTES.home)} />;
}

function AdminShell({ onBack }) {
  const [tab, setTab] = useState(() => {
    const fromHash = window.location.hash.replace('#', '');
    return TABS.some((t) => t.id === fromHash) ? fromHash : TABS[0].id;
  });
  const choose = (id) => {
    setTab(id);
    window.history.replaceState(null, '', `#${id}`);
  };
  // /admin#users etc. links switch tabs too
  useEffect(() => {
    const onHash = () => {
      const id = window.location.hash.replace('#', '');
      if (TABS.some((t) => t.id === id)) setTab(id);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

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
        <nav className="admin-tabs" role="tablist" onKeyDown={handleTabListKeyDown} aria-label="Admin sections">
          {TABS.map((t) => (
            <button key={t.id} type="button" role="tab" id={`admin-tab-${t.id}`} aria-selected={tab === t.id} aria-controls="admin-panel" className={tab === t.id ? 'is-active' : ''} onClick={() => choose(t.id)}>
              {t.label}
            </button>
          ))}
        </nav>
        <div id="admin-panel" role="tabpanel" aria-labelledby={`admin-tab-${tab}`} className="admin-panel">
          {/* One boundary per tab (keyed by tab): a bad field in one tab shows a small
              message there instead of taking down the whole Admin screen. */}
          <ErrorBoundary key={tab} fallback={TabError}>
            {tab === 'overview' && <OverviewTab />}
            {tab === 'users' && <UsersTab />}
            {tab === 'activity' && <ActivityTab />}
            {tab === 'inbox' && <InboxTab />}
            {tab === 'payments' && <PaymentsTab />}
            {tab === 'feed' && <FeedTab />}
            {tab === 'platform' && <PlatformTab />}
            {tab === 'health' && <HealthTab />}
          </ErrorBoundary>
        </div>
      </main>
    </div>
  );
}
