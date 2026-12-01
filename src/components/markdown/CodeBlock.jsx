import { useState } from 'react';
import Icon from '../Icon';
import { t } from '../../i18n';

const COPIED_RESET_MS = 1600;

export default function CodeBlock({ language, code }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), COPIED_RESET_MS);
    } catch {
      // Clipboard can be blocked (e.g. insecure context); nothing useful to show
    }
  };

  return (
    <div className="code-block">
      <div className="code-block__bar">
        <span className="code-block__lang">{language || 'code'}</span>
        <button className="code-block__copy" onClick={copy} aria-label={t('chat.copyCode')}>
          <Icon name={copied ? 'check' : 'copy'} size={14} />
          {copied ? t('common.copied') : t('common.copy')}
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}
