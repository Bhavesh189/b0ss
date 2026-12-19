import { useState } from 'react';
import { t } from '../../i18n';
import { Field } from '../Field';
import './PasswordField.css';

export default function PasswordField({ label, hint, error, onChange, ...props }) {
  const [visible, setVisible] = useState(false);
  return (
    <Field label={label} hint={hint} error={error}>
      {(a11y) => (
        <div className="password-field">
          <input {...a11y} {...props} className="input" type={visible ? 'text' : 'password'}
            autoCapitalize="none" spellCheck={false} onChange={(event) => onChange(event.target.value)} />
          <button type="button" disabled={props.disabled} aria-controls={a11y.id}
            aria-label={t(visible ? 'auth.hidePassword' : 'auth.showPassword')}
            onClick={() => setVisible((value) => !value)}>
            <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" />
              <circle cx="12" cy="12" r="3" />
              {visible && <path d="M3 3l18 18" />}
            </svg>
          </button>
        </div>
      )}
    </Field>
  );
}
