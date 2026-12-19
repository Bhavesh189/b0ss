import { useMemo, useRef, useState } from 'react';
import qrcode from 'qrcode-generator';
import Button from '../../components/Button';
import Modal from '../../components/Modal';
import { TextField } from '../../components/Field';
import { useToast } from '../../context/ToastContext';
import { t } from '../../i18n';
import { api } from '../../services';
import { errorMessage } from '../../utils/errors';
import { formatMoney, formatTokens } from '../../utils/tokens';
import { cleanUtr, upiOrderView } from './upiOrderState';

/*
  Pay by UPI (India). No payment gateway:
    1. The QR / "Open UPI app" link carries B0SS's UPI ID and the exact amount.
    2. After paying, the user types the 12-digit UPI transaction ID (UTR).
    3. The order goes to Admin -> Payments; tokens arrive once it is approved
       (within 24 hours). Nothing here credits anything by itself.
  Only the UPI ID is shown, never bank details.
*/

/** QR as plain SVG squares (no innerHTML). Black on white so every UPI app can scan it. */
function UpiQr({ value }) {
  const { size, path } = useMemo(() => {
    const qr = qrcode(0, 'M');
    qr.addData(value);
    qr.make();
    const count = qr.getModuleCount();
    let d = '';
    for (let row = 0; row < count; row += 1) {
      for (let col = 0; col < count; col += 1) if (qr.isDark(row, col)) d += `M${col + 4} ${row + 4}h1v1h-1z`;
    }
    return { size: count + 8, path: d };
  }, [value]);
  return (
    <svg className="upi-pay__qr" viewBox={`0 0 ${size} ${size}`} role="img" aria-label={t('wallet.upi.qrLabel')} shapeRendering="crispEdges">
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}

const isPhone = () => typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');

export default function UpiPayDialog({ order, onClose, onSubmitted, defaultUtr = '' }) {
  const toast = useToast();
  // The order is server data: only render-safe fields reach React,
  // the QR link must match the shown payee/amount, and only a real
  // awaiting_payment order can be paid or submitted (upiOrderState).
  const view = upiOrderView(order);
  const [utr, setUtr] = useState(() => cleanUtr(defaultUtr));
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(Boolean(view?.submitted));
  const submitting = useRef(false);
  const clean = cleanUtr(utr);
  const upiLink = view?.upiLink ?? null;

  const submit = async () => {
    if (submitting.current || !view?.canSubmit) return;
    if (!/^\d{12}$/.test(clean)) {
      setError(t('wallet.upi.utrInvalid'));
      return;
    }
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      await api.wallet.submitPayment(view.topupId, { utr: clean });
      setDone(true);
      onSubmitted?.();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  const copyId = async () => {
    if (!view?.upiId) return;
    try {
      await navigator.clipboard.writeText(view.upiId);
      toast.show(t('wallet.upi.copied'));
    } catch {
      /* clipboard blocked: the ID is visible anyway */
    }
  };

  // Enter in the UTR field submits, like the footer button: the field is
  // not inside a <form> (the button lives in the Modal footer slot), so the
  // browser has no implicit submission to trigger.
  const onUtrKeyDown = (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      submit();
    }
  };

  if (!view) return null;
  return (
    <Modal
      isOpen
      onClose={onClose}
      title={done ? t('wallet.upi.doneTitle') : t('wallet.upi.title')}
      footer={
        done || !view.payable ? (
          <Button variant="primary" onClick={onClose}>
            {t('wallet.upi.close')}
          </Button>
        ) : (
          <>
            <Button variant="secondary" onClick={onClose}>
              {t('wallet.upi.later')}
            </Button>
            <Button variant="primary" onClick={submit} isLoading={busy} disabled={!view.canSubmit}>
              {t('wallet.upi.submit')}
            </Button>
          </>
        )
      }
    >
      {done ? (
        <div className="upi-pay upi-pay--done">
          <p className="upi-pay__thanks">{t('wallet.upi.thanks')}</p>
          {view.ref && <p className="upi-pay__muted">{t('wallet.upi.ref', { ref: view.ref })}</p>}
        </div>
      ) : !view.payable ? (
        <div className="upi-pay">
          <p className="upi-pay__muted">{t('wallet.upi.notPayable')}</p>
          {view.ref && <p className="upi-pay__muted">{t('wallet.upi.ref', { ref: view.ref })}</p>}
        </div>
      ) : (
        <div className="upi-pay">
          <div className="upi-pay__summary">
            <span className="upi-pay__amount">{formatMoney(view.amount)}</span>
            <span className="upi-pay__muted">{t('wallet.upi.forTokens', { tokens: formatTokens(view.tokens) })}</span>
          </div>
          <ol className="upi-pay__steps">
            <li>{t('wallet.upi.step1')}</li>
            <li>{t('wallet.upi.step2')}</li>
          </ol>
          {upiLink && (
            <div className="upi-pay__qr-wrap">
              <UpiQr value={upiLink} />
            </div>
          )}
          {isPhone() && upiLink && (
            <a className="button button--primary button--md upi-pay__app" href={upiLink}>
              {t('wallet.upi.openApp')}
            </a>
          )}
          <dl className="upi-pay__facts">
            {view.upiId && (
              <div>
                <dt>{t('wallet.upi.upiId')}</dt>
                <dd>
                  <code>{view.upiId}</code>
                  <button type="button" className="upi-pay__copy" onClick={copyId}>
                    {t('wallet.upi.copy')}
                  </button>
                </dd>
              </div>
            )}
            {view.ref && (
              <div>
                <dt>{t('wallet.upi.reference')}</dt>
                <dd>
                  <code>{view.ref}</code>
                </dd>
                <dd className="upi-pay__muted">{t('wallet.upi.referenceHint')}</dd>
              </div>
            )}
          </dl>
          <TextField
            label={t('wallet.upi.utrLabel')}
            hint={t('wallet.upi.utrHint')}
            error={error}
            value={utr}
            onChange={setUtr}
            onKeyDown={onUtrKeyDown}
            inputMode="numeric"
            autoComplete="off"
            maxLength={16}
            placeholder="123456789012"
          />
        </div>
      )}
    </Modal>
  );
}
