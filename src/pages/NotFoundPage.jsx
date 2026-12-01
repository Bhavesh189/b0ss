import { Link } from 'react-router-dom';
import BossOrb from '../components/BossOrb';
import { ROUTES } from '../config/app';
import { t } from '../i18n';
import './NotFoundPage.css';

export default function NotFoundPage() {
  return (
    <div className="page not-found">
      <BossOrb size={72} />
      <h1>{t('notFound.title')}</h1>
      <p>{t('notFound.body')}</p>
      <Link to={ROUTES.home} className="not-found__link">
        {t('notFound.back')}
      </Link>
    </div>
  );
}
