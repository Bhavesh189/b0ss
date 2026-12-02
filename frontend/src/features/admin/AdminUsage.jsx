import { useEffect, useState } from 'react';
import Icon from '../../components/Icon';
import { useAuth } from '../../context/AuthContext';
import { api } from '../../services';
import { formatMoney, formatTokens } from '../../utils/tokens';
import './AdminUsage.css';

/*
  Admin → Usage: what the AI costs B0SS (estimated from provider token counts
  × the model price table) against the monthly budget, what token packs
  earned, per day / per model, and the top spenders. GET /admin/usage.
  Needs the normal B0SS API (not the laptop controller), so it only loads
  while the server is up and you are signed in.
*/
const RELAY_LABEL = { up: 'On — using the laptop key', down: 'Off — using this server\'s key', off: 'Not set up', unknown: 'Checking' };
const usd = (n) => `$${Number(n ?? 0).toFixed(n >= 100 ? 0 : 2)}`;

export default function AdminUsage() {
  const { status } = useAuth();
  const [days, setDays] = useState(30);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (status !== 'signed-in') return undefined;
    let alive = true;
    setError(null);
    api.adminUsage
      .get({ days })
      .then((value) => alive && setData(value))
      .catch((failure) => alive && setError(failure));
    return () => {
      alive = false;
    };
  }, [status, days]);

  if (status !== 'signed-in') return null;

  return (
    <section className="admin-card admin-usage" aria-labelledby="admin-usage-title">
      <div className="admin-usage__head">
        <h2 id="admin-usage-title" className="admin-usage__title">
          Usage &amp; revenue
        </h2>
        <div className="admin-seg" role="tablist" aria-label="Period">
          {[7, 30, 90].map((value) => (
            <button key={value} type="button" role="tab" aria-selected={days === value} className={days === value ? 'is-active' : ''} onClick={() => setDays(value)}>
              {value}d
            </button>
          ))}
        </div>
      </div>

      {error ? (
        <p className="admin-card__error">
          <Icon name="alert" size={15} /> {error.code === 'network' ? 'B0SS API is not reachable. Start the server to see usage.' : error.message}
        </p>
      ) : !data ? (
        <p className="admin-card__sub">Loading…</p>
      ) : (
        <>
          <dl className="admin-usage__kpis">
            <Kpi label={`AI spend (${data.month})`} value={usd(data.spend.usd)} sub={`${formatTokens(data.spend.tokens)} tokens · ${data.spend.calls} calls`} />
            <Kpi
              label="Budget left"
              value={data.budget.usd ? usd(data.budget.remainingUsd) : 'No cap'}
              sub={data.budget.usd ? `${data.budget.percentUsed}% of ${usd(data.budget.usd)}` : 'Set PLATFORM_MONTHLY_BUDGET_USD'}
              tone={data.budget.percentUsed >= 90 ? 'bad' : data.budget.percentUsed >= 70 ? 'warn' : 'ok'}
            />
            {data.revenue.thisMonth.length ? (
              data.revenue.thisMonth.map((r) => (
                <Kpi key={r.currency} label="Pack revenue (month)" value={formatMoney({ amount: r.amount, currency: r.currency })} sub={`${r.purchases} purchases · ${formatTokens(r.tokensSold)} tokens sold`} />
              ))
            ) : (
              <Kpi label="Pack revenue (month)" value="—" sub="No purchases yet" />
            )}
          </dl>

          {data.routing && (
            <p className="admin-usage__route">
              <span className={`admin-dot admin-dot--${data.routing.relay.state === 'up' ? 'ok' : data.routing.relay.state === 'off' ? 'idle' : 'bad'}`} aria-hidden="true" />
              <span>
                Laptop AI relay: <strong>{RELAY_LABEL[data.routing.relay.state] ?? data.routing.relay.state}</strong>
                {data.routing.relayPercent !== null && ` · ${data.routing.relayPercent}% of calls via laptop (${data.routing.relayCalls} relay / ${data.routing.directCalls} direct, ${days}d)`}
              </span>
            </p>
          )}

          {data.budget.usd && (
            <div className="admin-usage__bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={data.budget.percentUsed} aria-label="Budget used">
              <span style={{ width: `${Math.min(100, data.budget.percentUsed)}%` }} />
            </div>
          )}

          <h3 className="admin-usage__sub">Spend per day</h3>
          <DayChart daily={data.daily} />

          <div className="admin-usage__tables">
            <div>
              <h3 className="admin-usage__sub">Per model</h3>
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>Model</th>
                    <th className="num">Tokens</th>
                    <th className="num">Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {data.models.length ? (
                    data.models.map((m) => (
                      <tr key={m.model}>
                        <td className="mono">{m.model}</td>
                        <td className="num">{formatTokens(m.tokens)}</td>
                        <td className="num">{usd(m.costUsd)}</td>
                      </tr>
                    ))
                  ) : (
                    <tr>
                      <td colSpan={3}>No AI calls yet.</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            <div>
              <h3 className="admin-usage__sub">Top spenders</h3>
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>User</th>
                    <th className="num">Tokens</th>
                    <th className="num">Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {data.topUsers.length ? (
                    data.topUsers.map((u) => (
                      <tr key={u.userId}>
                        <td>
                          <span className="admin-usage__user">{u.name}</span>
                          <span className="admin-usage__email">{u.email ?? 'guest'}</span>
                        </td>
                        <td className="num">{formatTokens(u.tokens)}</td>
                        <td className="num">{usd(u.costUsd)}</td>
                      </tr>
                    ))
                  ) : (
                    <tr>
                      <td colSpan={3}>Nobody yet.</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
          {data.revenue.packs.length > 0 && (
            <p className="admin-card__hint">
              Packs sold ({days}d): {data.revenue.packs.map((p) => `${p.packId} × ${p.purchases}`).join(' · ')}
            </p>
          )}
          <p className="admin-card__hint">Spend is an estimate: provider token counts × the price table in backend/src/config/pricing.js (override with AI_PRICE_TABLE). Check the real bill in Google AI Studio.</p>
        </>
      )}
    </section>
  );
}

function Kpi({ label, value, sub, tone }) {
  return (
    <div className={`admin-usage__kpi ${tone ? `is-${tone}` : ''}`}>
      <dt>{label}</dt>
      <dd>{value}</dd>
      <span>{sub}</span>
    </div>
  );
}

function DayChart({ daily }) {
  const max = Math.max(0.0001, ...daily.map((d) => d.costUsd));
  return (
    <div className="admin-usage__chart">
      {daily.map((d) => (
        <span key={d.date} className="admin-usage__col" title={`${d.date}: ${usd(d.costUsd)} · ${formatTokens(d.tokens)} tokens${d.revenueMinor ? ` · revenue ${formatMoney({ amount: d.revenueMinor, currency: 'INR' })}` : ''}`}>
          <span className="admin-usage__barcol" style={{ height: `${Math.round((d.costUsd / max) * 100)}%` }} />
          {d.revenueMinor > 0 && <span className="admin-usage__rev" aria-hidden="true" />}
        </span>
      ))}
    </div>
  );
}
