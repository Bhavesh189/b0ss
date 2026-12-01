import Button from '../../components/Button';
import Skeleton from '../../components/Skeleton';
import Toggle from '../../components/Toggle';
import { PERMISSION_TOGGLES } from '../../config/app';
import { useAsync } from '../../hooks/useAsync';
import { t } from '../../i18n';
import { api } from '../../services';
import { formatShortDate } from '../../utils/date';
import { SettingsGroup, SettingsNote, SettingsRow, SettingsSectionHeader } from './SettingsBlocks';
import { useSettingsAction } from './useSettingsAction';

// What B0SS may do on its own, plus access you granted along the way (GET/PATCH /permissions)
export default function PermissionsSection() {
  const run = useSettingsAction();
  const permissions = useAsync(() => api.permissions.get(), []);
  const toggles = permissions.data?.toggles ?? {};
  const grants = permissions.data?.grants ?? [];

  // Optimistic: flip now, roll back if the server refuses
  const setToggle = async (id, value) => {
    permissions.setData((data) => ({ ...data, toggles: { ...data.toggles, [id]: value } }));
    const ok = await run(() => api.permissions.update({ [id]: value }));
    if (!ok) permissions.setData((data) => ({ ...data, toggles: { ...data.toggles, [id]: !value } }));
  };

  const revoke = async (grant) => {
    if (await run(() => api.permissions.revokeGrant(grant.id), t('permissions.revoked'))) {
      permissions.setData((data) => ({ ...data, grants: data.grants.filter((item) => item.id !== grant.id) }));
    }
  };

  return (
    <>
      <SettingsSectionHeader title={t('settings.sections.permissions')} description={t('settings.descriptions.permissions')} />
      <SettingsGroup title={t('permissions.actions')} description={t('permissions.actionsHint')}>
        {permissions.isLoading ? (
          <Skeleton count={4} height={44} />
        ) : (
          PERMISSION_TOGGLES.map(({ id }) => (
            <SettingsRow key={id} label={t(`permissions.toggles.${id}.label`)} hint={t(`permissions.toggles.${id}.hint`)}>
              <Toggle checked={Boolean(toggles[id])} onChange={(value) => setToggle(id, value)} label={t(`permissions.toggles.${id}.label`)} />
            </SettingsRow>
          ))
        )}
      </SettingsGroup>

      <SettingsGroup title={t('permissions.grants')} description={t('permissions.grantsHint')}>
        {grants.length === 0 ? (
          <SettingsNote>{t('permissions.noGrants')}</SettingsNote>
        ) : (
          grants.map((grant) => (
            <SettingsRow key={grant.id} label={grant.label} hint={t('permissions.grantedOn', { date: formatShortDate(grant.grantedAt) })}>
              <Button size="sm" variant="ghost" onClick={() => revoke(grant)}>
                {t('settings.revoke')}
              </Button>
            </SettingsRow>
          ))
        )}
      </SettingsGroup>
    </>
  );
}
