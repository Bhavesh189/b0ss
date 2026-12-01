import { Link } from 'react-router-dom';
import BrandMark from '../components/brand/BrandMark';
import { ROUTES } from '../config/app';
import { t } from '../i18n';
import './NotFoundPage.css';

export default function NotFoundPage() {
  return (
    <div className="page not-found">
      <BrandMark size={48} />
      <h1>{t('notFound.title')}</h1>
      <p>{t('notFound.body')}</p>
      <Link to={ROUTES.home} className="not-found__link">
        {t('notFound.back')}
      </Link>
    </div>
  );
}
