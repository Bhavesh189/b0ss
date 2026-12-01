import { Link } from 'react-router-dom';
import Icon from '../../components/Icon';
import { LEGAL_PAGES, ROUTES } from '../../config/app';
import { t } from '../../i18n';
import { SettingsGroup, SettingsSectionHeader } from './SettingsBlocks';

export default function LegalSection() {
  return (
    <>
      <SettingsSectionHeader title={t('settings.sections.legal')} description={t('settings.descriptions.legal')} />
      <div className="ai-notice">
        <Icon name="alert" size={18} />
        <p>{t('legal.aiNotice')}</p>
      </div>
      <SettingsGroup>
        <ul className="link-list">
          {LEGAL_PAGES.map((page) => (
            <li key={page}>
              <Link to={ROUTES.legal(page)} className="link-list__item">
                <Icon name="legal" size={16} />
                <span>{t(`legal.pages.${page}.title`)}</span>
                <Icon name="chevronRight" size={16} />
              </Link>
            </li>
          ))}
        </ul>
      </SettingsGroup>
    </>
  );
}
