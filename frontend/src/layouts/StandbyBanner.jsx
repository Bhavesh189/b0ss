import BrandMark from '../components/brand/BrandMark';
import { t } from '../i18n';
import './StandbyBanner.css';

// Shown while the production build has no backend yet: calm, informative, never an error
export default function StandbyBanner() {
  return (
    <div className="standby-banner" role="status">
      <BrandMark size={18} state="thinking" />
      <p>
        <strong>{t('standby.title')}</strong> <span>{t('standby.body')}</span>
      </p>
    </div>
  );
}
