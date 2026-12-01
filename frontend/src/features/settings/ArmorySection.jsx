import { Link } from 'react-router-dom';
import Icon from '../../components/Icon';
import { ROUTES } from '../../config/app';
import { t } from '../../i18n';
import PlatformGrid from '../armory/PlatformGrid';
import TrustNotice from '../armory/TrustNotice';
import { useArmoryPlatforms } from '../armory/useArmory';
import { SettingsSectionHeader } from './SettingsBlocks';

// The same key store as /armory, without the programs / reports browser
export default function ArmorySection() {
  const platforms = useArmoryPlatforms();
  return (
    <>
      <SettingsSectionHeader title={t('settings.sections.armory')} description={t('settings.descriptions.armory')} />
      <TrustNotice />
      <PlatformGrid platforms={platforms} />
      <Link to={ROUTES.armory} className="settings-link">
        {t('armory.openArmory')}
        <Icon name="arrowRight" size={15} />
      </Link>
    </>
  );
}
