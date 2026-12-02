import { useState } from 'react';
import Button from '../../components/Button';
import { TextField } from '../../components/Field';
import GuestNotice from '../../components/GuestNotice';
import Icon from '../../components/Icon';
import Skeleton from '../../components/Skeleton';
import { useAsync } from '../../hooks/useAsync';
import { t } from '../../i18n';
import { api } from '../../services';
import { formatShortDate } from '../../utils/date';
import { errorMessage } from '../../utils/errors';
import { SettingsGroup, SettingsNote, SettingsSectionHeader } from './SettingsBlocks';
import { goToSafeUrl } from '../../utils/url';

// Amounts are in the smallest currency unit (paise for INR), as in the API
const formatMoney = ({ amount, currency }) =>
  new Intl.NumberFormat('en-IN', { style: 'currency', currency, maximumFractionDigits: 0 }).format(amount / 100);

/*
  Balance, top-up and history. Top-up only: there are no withdrawals.
  A top-up asks the server for a checkout session and sends the browser to
  the gateway. The balance changes only when the gateway confirms the
  payment to the server (webhook), never on the client. Without a gateway
  the server says payments_unavailable and we show that plainly.
*/
export default function WalletSection() {
  const wallet = useAsync(() => api.wallet.get().catch(() => null), []);
  const transactions = useAsync(() => api.wallet.listTransactions({ limit: 20 }), []);
  const data = wallet.data;
  const paymentsReady = Boolean(data?.paymentsAvailable);

  return (
    <>
      <SettingsSectionHeader title={t('settings.sections.wallet')} description={t('settings.descriptions.wallet')} />
      <GuestNotice />

      <div className="wallet-balance card">
        <div>
          <span className="wallet-balance__label">{t('wallet.balance')}</span>
          {wallet.isLoading ? (
            <Skeleton count={1} height={40} />
          ) : (
            <span className="wallet-balance__amount">{data ? data.credits.toLocaleString('en-IN') : '0'}</span>
          )}
          <span className="wallet-balance__unit">{t('wallet.credits')}</span>
        </div>
        <span className="wallet-balance__icon">
          <Icon name="wallet" size={22} />
        </span>
      </div>

      <SettingsGroup title={t('wallet.topUp')} description={t('wallet.topUpHint')}>
        {!wallet.isLoading && !paymentsReady && <SettingsNote icon={<Icon name="lock" size={15} />}>{t('wallet.unavailable')}</SettingsNote>}
        {data?.packs?.length > 0 && <TopUpForm wallet={data} disabled={!paymentsReady} />}
      </SettingsGroup>

      <SettingsGroup title={t('wallet.history')}>
        {transactions.isLoading ? (
          <Skeleton count={3} height={44} />
        ) : !transactions.data?.items?.length ? (
          <SettingsNote>{t('wallet.noTransactions')}</SettingsNote>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>{t('wallet.date')}</th>
                <th>{t('wallet.description')}</th>
                <th className="data-table__num">{t('wallet.credits')}</th>
                <th className="data-table__num">{t('wallet.amount')}</th>
              </tr>
            </thead>
            <tbody>
              {transactions.data.items.map((item) => (
                <tr key={item.id}>
                  <td>{formatShortDate(item.createdAt)}</td>
                  <td>{item.description}</td>
                  <td className={`data-table__num ${item.credits > 0 ? 'is-positive' : ''}`}>
                    {item.credits > 0 ? '+' : ''}
                    {item.credits.toLocaleString('en-IN')}
                  </td>
                  <td className="data-table__num">{item.amount ? formatMoney(item.amount) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </SettingsGroup>
    </>
  );
}

function TopUpForm({ wallet, disabled }) {
  const [packId, setPackId] = useState(wallet.packs[0]?.id ?? null);
  const [custom, setCustom] = useState('');
  const [error, setError] = useState('');
  const [isPaying, setIsPaying] = useState(false);
  const currency = wallet.packs[0]?.price.currency ?? 'INR';
  const minCustom = wallet.minCustomAmount ?? 0;

  const pay = async () => {
    setError('');
    const customAmount = Math.round(Number(custom) * 100);
    if (custom && customAmount < minCustom) return setError(t('wallet.minAmount', { amount: formatMoney({ amount: minCustom, currency }) }));
    setIsPaying(true);
    try {
      const intent = await api.wallet.createTopup(custom ? { amount: customAmount } : { packId });
      // Hosted checkout: leave the app; the server confirms the payment via webhook
      if (intent?.checkoutUrl) goToSafeUrl(intent.checkoutUrl);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setIsPaying(false);
    }
  };

  return (
    <div className="topup">
      <div className="topup__packs" role="radiogroup" aria-label={t('wallet.packs')}>
        {wallet.packs.map((pack) => (
          <button
            key={pack.id}
            type="button"
            role="radio"
            aria-checked={!custom && packId === pack.id}
            className="topup__pack"
            onClick={() => {
              setPackId(pack.id);
              setCustom('');
            }}
            disabled={disabled}
          >
            {pack.badge && <span className="tag tag--accent">{pack.badge}</span>}
            <span className="topup__credits">{pack.credits.toLocaleString('en-IN')}</span>
            <span className="topup__unit">{t('wallet.credits')}</span>
            <span className="topup__price">{formatMoney(pack.price)}</span>
          </button>
        ))}
      </div>
      <div className="topup__custom">
        <TextField
          label={t('wallet.customAmount', { currency })}
          type="number"
          inputMode="decimal"
          min={minCustom / 100}
          value={custom}
          onChange={setCustom}
          disabled={disabled}
          error={error || undefined}
          hint={t('wallet.minAmount', { amount: formatMoney({ amount: minCustom, currency }) })}
        />
        <Button variant="primary" onClick={pay} isLoading={isPaying} disabled={disabled}>
          {t('wallet.continue')}
        </Button>
      </div>
    </div>
  );
}
