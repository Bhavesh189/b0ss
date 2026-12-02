import { Link } from 'react-router-dom';
import BrandLockup from '../components/brand/BrandLockup';
import Icon from '../components/Icon';
import { ROUTES } from '../config/app';
import { env } from '../config/env';
import { t } from '../i18n';
import './AuthPages.css';

/*
  Shared frame for /login and /signup: logo, title, form, footer link.
  Before launch (standby) the form is shown disabled with a calm
  "sign-in opens soon" note, so the page explains itself instead of failing.
*/
export default function AuthShell({ title, subtitle, onSubmit, children, footer }) {
  const isStandby = env.isStandby;

  return (
    <div className="auth">
      <Link to={ROUTES.home} className="auth__logo" aria-label="B0SS">
        <BrandLockup size={52} layout="stacked" />
      </Link>
      <form className="auth__card" onSubmit={onSubmit} noValidate>
        <header className="auth__header">
          <h1>{title}</h1>
          <p>{subtitle}</p>
        </header>
        {isStandby && (
          <div className="auth__standby" role="status">
            <Icon name="lock" size={16} />
            <div>
              <strong>{t('standby.authTitle')}</strong>
              <p>{t('standby.authBody')}</p>
            </div>
          </div>
        )}
        <fieldset className="auth__fields" disabled={isStandby}>
          {children}
        </fieldset>
      </form>
      <p className="auth__footer">{footer}</p>
    </div>
  );
}
