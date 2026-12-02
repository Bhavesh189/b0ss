import { useState } from 'react';
import AsyncContent from '../components/AsyncContent';
import PageHeader from '../components/PageHeader';
import Toggle from '../components/Toggle';
import { useToast } from '../context/ToastContext';
import { useAsync } from '../hooks/useAsync';
import { t } from '../i18n';
import { api } from '../services';
import { formatShortDate } from '../utils/date';
import { errorMessage } from '../utils/errors';
import { safeUrl } from '../utils/url';
import './FeedPage.css';

/*
  The Feed: bugs B0SS found, shown ONLY after the platform report was publicly
  disclosed (the server verifies that with HackerOne / Bugcrowd). Every item
  is credited to B0SS; the account that ran the hunt is never shown. The
  signed-in owner sees their own disclosed reports with a switch to keep any
  of them out of the public Feed.
*/
export default function FeedPage() {
  const feed = useAsync(() => api.feed.list({ limit: 50 }), []);
  const items = feed.data?.items ?? [];
  const mine = feed.data?.mine ?? [];

  const setMineItem = (next) =>
    feed.setData((current) => ({
      ...current,
      mine: current.mine.map((m) => (m.id === next.id ? { ...m, ...next } : m)),
      items: next.optedOut ? current.items.filter((i) => i.id !== next.id) : current.items.some((i) => i.id === next.id) || next.hiddenByAdmin ? current.items : [{ ...next, mine: true }, ...current.items],
    }));

  return (
    <div className="page page--narrow">
      <PageHeader title={t('feed.title')} subtitle={t('feed.subtitle')} />

      <AsyncContent
        isLoading={feed.isLoading}
        error={feed.error}
        onRetry={feed.reload}
        isEmpty={items.length === 0 && mine.length === 0}
        skeleton={{ count: 2, height: 200 }}
        empty={{ title: t('feed.emptyTitle'), description: feed.data?.awaitingDisclosure ? `${t('feed.emptyBody')} ${t('feed.awaiting', { count: feed.data.awaitingDisclosure })}` : t('feed.emptyBody') }}
      >
        <div className="stack stagger">
          {items.map((item) => (
            <FeedItem key={item.id} item={item} />
          ))}
        </div>

        {mine.length > 0 && <MyDisclosures items={mine} onChange={setMineItem} />}
      </AsyncContent>
    </div>
  );
}

function FeedItem({ item }) {
  const [open, setOpen] = useState(false);
  const steps = item.timeline ?? [];
  return (
    <article className="card feed-bug">
      <div className="feed-bug__meta">
        <span className={`feed-bug__sev feed-bug__sev--${item.severity}`}>{item.priority}</span>
        <span className="feed-bug__program">{item.program || item.platformName}</span>
        <span aria-hidden="true">·</span>
        <span>{t('feed.disclosed', { date: formatShortDate(item.disclosedAt) })}</span>
      </div>
      <h2 className="feed-bug__title">{item.title}</h2>
      <p className="feed-bug__credit">{t('feed.credit')}</p>

      {steps.length > 0 && (
        <div className="feed-bug__how">
          <button type="button" className="feed-bug__toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            {t('feed.howFound')}
          </button>
          {open && (
            <ol className="feed-bug__timeline">
              {steps.map((s, i) => (
                <li key={`${s.label}-${i}`}>
                  <span className="feed-bug__step">{s.label}</span>
                  {s.at && <time dateTime={s.at}>{formatShortDate(s.at)}</time>}
                </li>
              ))}
            </ol>
          )}
        </div>
      )}

      {safeUrl(item.publicUrl) && (
        <a className="feed-bug__link" href={safeUrl(item.publicUrl)} target="_blank" rel="noopener noreferrer">
          {t('feed.viewReport', { platform: item.platformName })}
        </a>
      )}
    </article>
  );
}

function MyDisclosures({ items, onChange }) {
  const toast = useToast();
  const [busy, setBusy] = useState(null);
  const toggle = async (item, show) => {
    setBusy(item.id);
    try {
      const next = await api.feed.setOptOut(item.id, !show);
      onChange(next);
      toast.success(show ? t('feed.optedIn') : t('feed.optedOut'));
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="feed-mine" aria-labelledby="feed-mine-title">
      <h2 id="feed-mine-title" className="feed-mine__title">{t('feed.yours')}</h2>
      <p className="feed-mine__hint">{t('feed.yoursHint')}</p>
      <ul className="feed-mine__list">
        {items.map((item) => (
          <li key={item.id} className="feed-mine__row">
            <span className="feed-mine__main">
              <span className="feed-mine__name">{item.title}</span>
              <span className="feed-mine__sub">
                {item.priority} · {item.program || item.platformName}
                {item.hiddenByAdmin && ` · ${t('feed.hiddenByAdmin')}`}
              </span>
            </span>
            <Toggle checked={!item.optedOut} disabled={busy === item.id} onChange={(show) => toggle(item, show)} label={t('feed.showInFeed')} />
          </li>
        ))}
      </ul>
    </section>
  );
}
