import { useEffect, useState } from 'react';
import Icon from '../../components/Icon';
import { useAuth } from '../../context/AuthContext';
import { api } from '../../services';
import { formatMoney, formatTokens } from '../../utils/tokens';
import './AdminUsage.css';
import { handleTabListKeyDown } from '../../utils/tabKeys';
import { adminUsageView } from './adminUsageRows';

/*
  Admin → Usage: what the AI costs B0SS against the monthly budget, today /
  this month / all time, per day, per model and per user (admin included),
  plus token-pack revenue. GET /admin/usage, CSV via GET /admin/usage.csv.

  Accuracy: figures use ONLY the token counts the provider returned in each
  response (prompt, cached, completion incl. reasoning) priced per model at
  the time of the call. Calls without usage are counted as "usage not
  reported", never guessed. The provider's billing page is the final word.
  Needs the normal B0SS API, so it only loads
  while the server is up and you are signed in.
*/
// Money: 4 decimals under $1 (small calls matter), 2 above, none from $100.
const finite = (n) => (typeof n === 'number' && Number.isFinite(n) ? n : 0);
const usd = (n) => {
  const v = Math.max(0, finite(n));
  return `$${v.toFixed(v >= 100 ? 0 : v >= 1 ? 2 : 4)}`;
};
const num = (n) => Math.max(0, finite(n)).toLocaleString('en-IN');

/** ₹1,234.50 (negative shows as −₹12.30). */
const inr = (n) => {
  const v = finite(n);
  return `${v < 0 ? '−' : ''}₹${Math.abs(v).toLocaleString('en-IN', { maximumFractionDigits: 2, minimumFractionDigits: Math.abs(v) < 100 ? 2 : 0 })}`;
};

export default function AdminUsage() {
  const { status } = useAuth();
  const [days, setDays] = useState(30);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [isExporting, setIsExporting] = useState(false);

  const exportCsv = async () => {
    setIsExporting(true);
    try {
      const blob = await api.adminUsage.exportCsv({ days });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `b0ss-ai-usage-${new Date().toISOString().slice(0, 10)}.csv`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (failure) {
      setError(failure);
    } finally {
      setIsExporting(false);
    }
  };

  useEffect(() => {
    if (status !== 'signed-in') return undefined;
    let alive = true;
    api.adminUsage
      .get({ days })
      .then((value) => {
        if (!alive) return;
        setData(adminUsageView(value));
        setError(null);
      })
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
        <div className="admin-seg" role="tablist" onKeyDown={handleTabListKeyDown} aria-label="Period">
          {[7, 30, 90].map((value) => (
            <button key={value} type="button" role="tab" aria-selected={days === value} className={days === value ? 'is-active' : ''} onClick={() => setDays(value)}>
              {value}d
            </button>
          ))}
        </div>
        <button type="button" className="admin-usage__export" onClick={exportCsv} disabled={isExporting || !data}>
          <Icon name="download" size={14} /> {isExporting ? 'Exporting…' : 'Export CSV'}
        </button>
      </div>

      {error && (
        <p className="admin-card__error">
          <Icon name="alert" size={15} /> {error.code === 'network' ? 'B0SS API is not reachable. Start the server to see usage.' : error.message}
        </p>
      )}
      {!data ? (
        !error && <p className="admin-card__sub">Loading…</p>
      ) : (
        <>
          {data.totals && (
            <dl className="admin-usage__kpis">
              <Kpi label="AI cost today" value={usd(data.totals.today.costUsd)} sub={`${formatTokens(data.totals.today.tokens)} tokens · ${num(data.totals.today.calls)} calls`} />
              <Kpi label="AI cost this month" value={usd(data.totals.month.costUsd)} sub={`${formatTokens(data.totals.month.tokens)} tokens · ${num(data.totals.month.calls)} calls`} />
              <Kpi label="AI cost all time" value={usd(data.totals.allTime.costUsd)} sub={`${formatTokens(data.totals.allTime.tokens)} tokens · ${num(data.totals.allTime.calls)} calls`} />
            </dl>
          )}
          <dl className="admin-usage__kpis">
            <Kpi
              label="Budget left"
              value={data.budget.usd ? usd(data.budget.remainingUsd) : 'No cap'}
              sub={data.budget.usd ? `${data.budget.percentUsed ?? 0}% of ${usd(data.budget.usd)}` : 'Set PLATFORM_MONTHLY_BUDGET_USD'}
              tone={(data.budget.percentUsed ?? 0) >= 90 ? 'bad' : (data.budget.percentUsed ?? 0) >= 70 ? 'warn' : 'ok'}
            />
            {data.revenue.thisMonth.length ? (
              data.revenue.thisMonth.map((r, i) => (
                <Kpi key={`${r.currency}#${i}`} label="Pack revenue (month)" value={formatMoney({ amount: r.amount, currency: r.currency })} sub={`${r.purchases} purchases · ${formatTokens(r.tokensSold)} tokens sold`} />
              ))
            ) : (
              <Kpi label="Pack revenue (month)" value="—" sub="No purchases yet" />
            )}
          </dl>

          {data.profit && (
            <>
              <h3 className="admin-usage__sub">Profit (₹)</h3>
              <dl className="admin-usage__kpis">
                {[['This month', data.profit.month], [`Last ${days} days`, data.profit.window], ['All time', data.profit.allTime]].map(([label, p]) => (
                  <Kpi
                    key={label}
                    label={`Profit · ${label}`}
                    value={inr(p.profitInr)}
                    sub={`${inr(p.revenueInr)} paid − ${inr(p.costInr)} AI cost${p.marginPercent != null ? ` · ${p.marginPercent}% margin` : ''}`}
                    tone={p.profitInr < 0 ? 'bad' : 'ok'}
                  />
                ))}
              </dl>
              <p className="admin-usage__note">{data.profit.note}{data.profit.inrPerUsd ? ` 1 USD ≈ ₹${Math.round(data.profit.inrPerUsd * 100) / 100}.` : ''}</p>
            </>
          )}

          {data.budget.usd && data.budget.percentUsed != null && (
            <div className="admin-usage__bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={data.budget.percentUsed} aria-label="Budget used">
              <span style={{ width: `${Math.min(100, Math.max(0, data.budget.percentUsed))}%` }} />
            </div>
          )}

          <h3 className="admin-usage__sub">Spend per day</h3>
          <DayChart daily={data.daily} />

          <h3 className="admin-usage__sub">Per user ({days}d)</h3>
          <div className="admin-usage__scroll">
            <table className="admin-table admin-table--wide">
              <thead>
                <tr>
                  <th>User</th>
                  <th className="num">Calls</th>
                  <th className="num">Prompt</th>
                  <th className="num">Cached</th>
                  <th className="num">Completion</th>
                  <th className="num">of which reasoning</th>
                  <th className="num">Cost</th>
                  <th className="num">Paid</th>
                  <th className="num">Profit</th>
                </tr>
              </thead>
              <tbody>
                {data.users.length ? (
                  data.users.map((u, i) => (
                    <tr key={`${u.userId}#${i}`}>
                      <td>
                        <span className="admin-usage__user">
                          {u.name}
                          {u.isAdmin && <span className="admin-usage__tag">Admin</span>}
                        </span>
                        <span className="admin-usage__email">{u.email ?? 'guest'}</span>
                      </td>
                      <td className="num">
                        {num(u.calls)}
                        {u.unreportedCalls > 0 && <span className="admin-usage__flag" title="The provider sent no token counts for these calls">{num(u.unreportedCalls)} usage not reported</span>}
                      </td>
                      <td className="num">{num(u.promptTokens)}</td>
                      <td className="num">{num(u.cachedTokens)}</td>
                      <td className="num">{num(u.completionTokens)}</td>
                      <td className="num">{num(u.reasoningTokens)}</td>
                      <td className="num">{usd(u.costUsd)}</td>
                      <td className="num">{u.revenueMinor ? inr(u.revenueMinor / 100) : '—'}</td>
                      <td className={`num ${u.profitInr < 0 ? 'is-loss' : ''}`}>{u.profitInr != null ? inr(u.profitInr) : '—'}</td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={9}>No AI calls yet.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <div className="admin-usage__tables">
            <div>
              <h3 className="admin-usage__sub">Per model</h3>
              <div className="admin-usage__scroll">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>Model</th>
                      <th className="num">Calls</th>
                      <th className="num">Prompt / cached</th>
                      <th className="num">Completion</th>
                      <th className="num">Cost</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.models.length ? (
                      data.models.map((m, i) => (
                        <tr key={`${m.model}#${i}`}>
                          <td className="mono">{m.model}</td>
                          <td className="num">{num(m.calls)}</td>
                          <td className="num">
                            {formatTokens(m.promptTokens ?? m.tokens)} / {formatTokens(m.cachedTokens ?? 0)}
                          </td>
                          <td className="num">{formatTokens(m.completionTokens ?? 0)}</td>
                          <td className="num">{usd(m.costUsd)}</td>
                        </tr>
                      ))
                    ) : (
                      <tr>
                        <td colSpan={5}>No AI calls yet.</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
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
                    data.topUsers.map((u, i) => (
                      <tr key={`${u.userId}#${i}`}>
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
          <p className="admin-card__hint">
            Estimated from token counts: only the numbers the AI provider returned with each reply, priced per model at the time of the call (cached input at the cached rate).
            {data.totals && data.totals.unreportedCalls > 0 && ` ${num(data.totals.unreportedCalls)} calls had no usage reported and are not counted in cost.`} The provider&apos;s billing page (dev.meta.ai) is the final word.
          </p>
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
  const max = daily.reduce((m, d) => Math.max(m, d.costUsd), 0.0001);
  return (
    <div className="admin-usage__chart">
      {daily.map((d, i) => (
        <span key={`${d.date}#${i}`} className="admin-usage__col" title={`${d.date}: ${usd(d.costUsd)} · ${formatTokens(d.tokens)} tokens${d.revenueMinor ? ` · revenue ${formatMoney({ amount: d.revenueMinor, currency: 'INR' })}` : ''}`}>
          <span className="admin-usage__barcol" style={{ height: `${Math.min(100, Math.max(0, Math.round((d.costUsd / max) * 100)))}%` }} />
          {d.revenueMinor > 0 && <span className="admin-usage__rev" aria-hidden="true" />}
        </span>
      ))}
    </div>
  );
}
