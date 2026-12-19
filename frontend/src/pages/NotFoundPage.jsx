import { Link } from 'react-router-dom';
import BrandLockup from '../components/brand/BrandLockup';
import BrandMark from '../components/brand/BrandMark';
import Icon from '../components/Icon';
import { ROUTES } from '../config/app';
import { t } from '../i18n';
import './NotFoundPage.css';

export default function NotFoundPage() {
  return (
    <main className="not-found">
      <Link to={ROUTES.home} className="not-found__logo" aria-label="B0SS"><BrandLockup size={32} /></Link>
      <div className="not-found__body">
        <div aria-hidden="true" className="not-found__number">4<BrandMark size={120} />4</div>
        <h1><span className="visually-hidden">404 </span>{t('notFound.title')}</h1>
        <p>{t('notFound.body')}</p>
        <Link to={ROUTES.home} className="not-found__link">
          <Icon name="home" size={17} /> {t('notFound.back')}
        </Link>
      </div>
    </main>
  );
}
