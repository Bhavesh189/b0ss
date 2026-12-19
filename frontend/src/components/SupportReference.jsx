import { useEffect, useState } from 'react';
import { t } from '../i18n';
import Icon from './Icon';
import './SupportReference.css';

// Use the same server-issued reference in the receipt and the support inbox.
export default function SupportReference({ id }) {
  const [status, setStatus] = useState('');
  useEffect(() => {
    if (!status) return;
    const timeout = setTimeout(() => setStatus(''), 3500);
    return () => clearTimeout(timeout);
  }, [status]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(String(id));
      setStatus('copied');
    } catch {
      setStatus('manual');
    }
  };

  return (
    <div className="support-reference">
      <div className="support-reference__line">
        <div>
          <span>{t('help.reference')}</span>
          <code dir="ltr">{id}</code>
        </div>
        <button type="button" onClick={copy} aria-label={t('help.copyReference')} title={t('help.copyReference')}>
          <Icon name={status === 'copied' ? 'check' : 'copy'} size={16} />
        </button>
      </div>
      <small role="status">{status === 'copied' ? t('common.copied') : status === 'manual' ? t('help.copyManually') : ''}</small>
    </div>
  );
}
