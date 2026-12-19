import { Link } from 'react-router-dom';
import Button from '../../components/Button';
import Icon from '../../components/Icon';
import { ROUTES } from '../../config/app';
import { t } from '../../i18n';
import { formatShortDate } from '../../utils/date';
import { formatTokens, formatUsd } from '../../utils/tokens';
import { usageView } from './usageRows';
import './UsageView.css';

/*
  Token usage for one account (from GET /me/usage → tokens):
  % used this month, used / remaining, $ spent this month, a per-day chart
  and recent hunts with what each cost. `compact` drops the chart + hunts
  (Settings → Usage).
*/
export default function UsageView({ tokens, compact = false }) {
  const view = usageView(tokens);
  if (!view) return null;
  const { percentUsed, usedThisMonth, available, balance, free, unlimited, daily, hunts, capsLifetime, costThisMonth } = view;
  const tone = unlimited ? 'ok' : percentUsed >= 90 ? 'danger' : percentUsed >= 70 ? 'warn' : 'ok';

  return (
    <div className="usage-view">
      <div className="usage-view__summary card">
        <div className="usage-view__head">
          <span className="usage-view__label">{t('usage.thisMonth')}</span>
          <span className="usage-view__percent">{unlimited ? t('usage.unlimited') : `${percentUsed}%`}</span>
        </div>
        <div
          className={`usage-bar usage-bar--${tone}`}
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={unlimited ? 0 : percentUsed}
          aria-label={t('usage.percentLabel')}
        >
          <span style={{ width: `${unlimited ? 0 : Math.max(percentUsed, usedThisMonth ? 1 : 0)}%` }} />
        </div>
        <dl className="usage-view__numbers">
          <div>
            <dt>{t('usage.used')}</dt>
            <dd>{formatTokens(usedThisMonth)}</dd>
          </div>
          <div>
            <dt>{t('usage.costThisMonth')}</dt>
            <dd>{formatUsd(costThisMonth)}</dd>
          </div>
          <div>
            <dt>{t('usage.remaining')}</dt>
            <dd>{unlimited ? '∞' : formatTokens(available)}</dd>
          </div>
          <div>
            <dt>{t('usage.free')}</dt>
            <dd>
              {formatTokens(free.remaining)} <small>/ {formatTokens(free.monthly)}</small>
            </dd>
          </div>
          <div>
            <dt>{t('usage.bought')}</dt>
            <dd>{formatTokens(balance)}</dd>
          </div>
          {capsLifetime && (
            <div>
              <dt>{t('usage.freeCap')}</dt>
              <dd>
                {formatTokens(capsLifetime.used)} <small>/ {formatTokens(capsLifetime.cap)}</small>
              </dd>
            </div>
          )}
        </dl>
        {!unlimited && (
          <div className="usage-view__actions">
            <Link to={ROUTES.settingsSection('wallet')} className="usage-view__buy">
              <Button variant={percentUsed >= 70 ? 'primary' : 'secondary'} icon={<Icon name="wallet" size={16} />}>
                {t('usage.buy')}
              </Button>
            </Link>
          </div>
        )}
      </div>

      {!compact && (
        <>
          <section className="usage-view__section">
            <h2>{t('usage.perDay')}</h2>
            <DailyChart days={daily} />
          </section>
          <section className="usage-view__section">
            <h2>{t('usage.recentHunts')}</h2>
            {hunts.length === 0 ? (
              <p className="usage-view__empty">{t('usage.noHunts')}</p>
            ) : (
              <ul className="usage-hunts">
                {hunts.map((hunt) => (
                  <li key={hunt.key}>
                    {hunt.chatId ? (
                      <Link to={ROUTES.chat(hunt.chatId)} className="usage-hunts__title">
                        {hunt.title || t('usage.untitled')}
                      </Link>
                    ) : (
                      <span className="usage-hunts__title">{hunt.title || t('usage.untitled')}</span>
                    )}
                    <span className="usage-hunts__date">{formatShortDate(hunt.lastAt)}</span>
                    <span className="usage-hunts__tokens">{formatTokens(hunt.tokens)}</span>
                    <span className="usage-hunts__cost">{formatUsd(hunt.costUsd)}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </div>
  );
}

// Plain CSS bars: one per day, height relative to the busiest day.
function DailyChart({ days }) {
  const max = Math.max(1, ...days.map((d) => d.tokens));
  const total = days.reduce((sum, d) => sum + d.tokens, 0);
  if (!total) return <p className="usage-view__empty">{t('usage.noUsage')}</p>;
  return (
    <div className="usage-chart" role="img" aria-label={t('usage.chartLabel', { total: formatTokens(total) })}>
      {days.map((day) => (
        <span key={day.key} className="usage-chart__col" title={`${day.date}: ${day.tokens.toLocaleString('en-IN')} tokens · ${formatUsd(day.costUsd)}`}>
          <span className="usage-chart__bar" style={{ height: `${Math.round((day.tokens / max) * 100)}%` }} />
        </span>
      ))}
      <span className="usage-chart__axis">
        <span>{formatShortDate(days[0].date)}</span>
        <span>{formatShortDate(days[days.length - 1].date)}</span>
      </span>
    </div>
  );
}
