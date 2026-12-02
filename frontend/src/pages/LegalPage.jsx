import { Link, Navigate, useNavigate, useParams } from 'react-router-dom';
import BrandLockup from '../components/brand/BrandLockup';
import Icon from '../components/Icon';
import { LEGAL_PAGES, ROUTES } from '../config/app';
import { LEGAL_CONTENT, LEGAL_UPDATED } from '../content/legal';
import { t } from '../i18n';
import { formatShortDate } from '../utils/date';
import './LegalPage.css';

// /legal/:page. Public, readable without an account.
export default function LegalPage() {
  const { page } = useParams();
  const navigate = useNavigate();
  if (!LEGAL_PAGES.includes(page)) return <Navigate to={ROUTES.legal('terms')} replace />;

  return (
    <div className="legal">
      <header className="legal__bar">
        <button type="button" className="legal__back" onClick={() => (window.history.length > 1 ? navigate(-1) : navigate(ROUTES.home))}>
          <Icon name="chevronLeft" size={16} />
          {t('legal.back')}
        </button>
        <Link to={ROUTES.home} aria-label="B0SS">
          <BrandLockup size={24} />
        </Link>
      </header>

      <article className="legal__article">
        <h1>{t(`legal.pages.${page}.title`)}</h1>
        <p className="legal__meta">{t('legal.updated', { date: formatShortDate(LEGAL_UPDATED) })}</p>
        {LEGAL_CONTENT[page].map((section) => (
          <section key={section.heading}>
            <h2>{section.heading}</h2>
            {section.body && <p>{section.body}</p>}
            {section.list && (
              <ul className="legal__list">
                {section.list.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            )}
          </section>
        ))}

        <nav className="legal__others" aria-label={t('legal.otherPages')}>
          {LEGAL_PAGES.filter((other) => other !== page).map((other) => (
            <Link key={other} to={ROUTES.legal(other)}>
              {t(`legal.pages.${other}.title`)}
            </Link>
          ))}
        </nav>
      </article>
    </div>
  );
}
