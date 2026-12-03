import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import Button from '../../components/Button';
import GuestNotice from '../../components/GuestNotice';
import Icon from '../../components/Icon';
import Skeleton from '../../components/Skeleton';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { useAsync } from '../../hooks/useAsync';
import { t } from '../../i18n';
import { api } from '../../services';
import { openRazorpayCheckout } from '../../services/payments/razorpayCheckout';
import { formatShortDate } from '../../utils/date';
import { errorMessage } from '../../utils/errors';
import { formatMoney, formatTokens } from '../../utils/tokens';
import { goToSafeUrl } from '../../utils/url';
import { announceUsageChanged } from '../usage/useTokenUsage';
import { SettingsGroup, SettingsNote, SettingsSectionHeader } from './SettingsBlocks';

/*
  Token wallet: "pay ₹X, get Y tokens". One-time payments, no subscription.
  Buying asks the server for a checkout (Stripe hosted page, primary; Razorpay popup only as a backup,
  whichever the server has set up). Tokens are added ONLY when the payment
  provider's signed webhook reaches the server; the browser just waits for
  the purchase to show as succeeded. Without a provider the server says so
  and Buy stays disabled.
*/
export default function WalletSection() {
  const wallet = useAsync(() => api.wallet.get().catch(() => null), []);
  const transactions = useAsync(() => api.wallet.listTransactions({ limit: 20 }), []);
  const usage = useAsync(() => api.auth.getUsage().catch(() => null), []);
  const [searchParams, setSearchParams] = useSearchParams();
  const toast = useToast();
  const data = wallet.data;
  // Test mode closes top-ups for normal users (server refuses them too).
  const testClosed = data?.platformMode === 'test' && data?.topupsOpen === false;
  const paymentsReady = Boolean(data?.paymentsAvailable) && !testClosed;
  const freeLeft = usage.data?.tokens?.free?.remaining;

  const refresh = () => {
    wallet.reload();
    transactions.reload();
    usage.reload();
    announceUsageChanged();
  };

  // Back from Stripe Checkout (?payment=success|cancelled): the webhook may land a moment later.
  useEffect(() => {
    const result = searchParams.get('payment');
    if (!result) return;
    setSearchParams({}, { replace: true });
    if (result === 'cancelled') toast.show(t('wallet.cancelled'));
    if (result === 'success') {
      toast.show(t('wallet.waiting'));
      const timers = [2000, 6000, 15000].map((ms) => setTimeout(refresh, ms));
      return () => timers.forEach(clearTimeout);
    }
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
            <span className="wallet-balance__amount">{formatTokens(data?.tokens ?? data?.credits ?? 0)}</span>
          )}
          <span className="wallet-balance__unit">
            {t('wallet.tokens')}
            {typeof freeLeft === 'number' && freeLeft > 0 && ` · ${t('wallet.freeLeft', { free: formatTokens(freeLeft) })}`}
          </span>
        </div>
        <span className="wallet-balance__icon">
          <Icon name="wallet" size={22} />
        </span>
      </div>

      <SettingsGroup title={t('wallet.topUp')} description={t('wallet.topUpHint')}>
        {!wallet.isLoading && !paymentsReady && <SettingsNote icon={<Icon name="lock" size={15} />}>{t(testClosed ? 'wallet.testMode' : 'wallet.unavailable')}</SettingsNote>}
        {data?.packs?.length > 0 && <PackGrid packs={data.packs} disabled={!paymentsReady} onPurchased={refresh} />}
        {paymentsReady && (
          <p className="wallet-secure-note">
            <Icon name="lock" size={13} />
            {t(data?.provider === 'razorpay' ? 'wallet.secureCheckoutBackup' : 'wallet.secureCheckout')}
          </p>
        )}
      </SettingsGroup>

      <SettingsGroup title={t('wallet.history')}>
        {transactions.isLoading ? (
          <Skeleton count={3} height={44} />
        ) : !transactions.data?.items?.length ? (
          <SettingsNote>{t('wallet.noTransactions')}</SettingsNote>
        ) : (
          <div className="data-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>{t('wallet.date')}</th>
                  <th>{t('wallet.description')}</th>
                  <th className="data-table__num">{t('wallet.tokens')}</th>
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
                      {formatTokens(Math.abs(item.credits))}
                    </td>
                    <td className="data-table__num">{item.amount ? formatMoney(item.amount) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </SettingsGroup>
    </>
  );
}

function PackGrid({ packs, disabled, onPurchased }) {
  const { user } = useAuth();
  const toast = useToast();
  const [busyId, setBusyId] = useState(null);

  // After the Razorpay popup: wait for the server (webhook) to confirm, then refresh.
  const waitForCredit = async (topupId) => {
    for (const ms of [1500, 3000, 5000, 8000, 12000]) {
      await new Promise((resolve) => setTimeout(resolve, ms));
      const purchase = await api.wallet.getTopup(topupId).catch(() => null);
      if (purchase?.status === 'succeeded') {
        toast.success(t('wallet.added', { tokens: formatTokens(purchase.tokens) }));
        onPurchased();
        return;
      }
    }
    toast.show(t('wallet.stillPending'));
    onPurchased();
  };

  const buy = async (pack) => {
    setBusyId(pack.id);
    try {
      const intent = await api.wallet.createTopup({ packId: pack.id });
      if (intent?.provider === 'razorpay') {
        const outcome = await openRazorpayCheckout(intent, { name: user?.name, email: user?.email });
        if (outcome === 'paid') {
          toast.show(t('wallet.waiting'));
          await waitForCredit(intent.topupId);
        }
      } else if (intent?.checkoutUrl) {
        goToSafeUrl(intent.checkoutUrl); // Stripe hosted page; comes back to ?payment=success
      }
    } catch (failure) {
      toast.error(errorMessage(failure));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="topup__packs">
      {packs.map((pack) => (
        <div key={pack.id} className="topup__pack">
          {pack.badge && <span className="tag tag--accent">{pack.badge}</span>}
          <span className="topup__name">{pack.name}</span>
          <span className="topup__credits">{formatTokens(pack.tokens)}</span>
          <span className="topup__unit">{t('wallet.tokens')}</span>
          <span className="topup__price">{formatMoney(pack.price)}</span>
          <span className="topup__rate">{t('wallet.perToken', { price: formatMoney({ amount: Math.round((pack.price.amount / pack.tokens) * 1_000_000), currency: pack.price.currency }) })}</span>
          <Button variant={pack.badge ? 'primary' : 'secondary'} onClick={() => buy(pack)} isLoading={busyId === pack.id} disabled={disabled || (busyId && busyId !== pack.id)}>
            {t('wallet.buy')}
          </Button>
        </div>
      ))}
    </div>
  );
}
