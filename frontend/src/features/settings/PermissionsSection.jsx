import Button from '../../components/Button';
import Skeleton from '../../components/Skeleton';
import { ErrorState } from '../../components/StateMessage';
import Toggle from '../../components/Toggle';
import { PERMISSION_TOGGLES } from '../../config/app';
import { useAsync } from '../../hooks/useAsync';
import { t } from '../../i18n';
import { api } from '../../services';
import { formatShortDate } from '../../utils/date';
import { grantRows, permissionToggles, withToggle, withoutGrant } from './permissionRows';
import { SettingsGroup, SettingsNote, SettingsRow, SettingsSectionHeader } from './SettingsBlocks';
import { useSettingsAction } from './useSettingsAction';
import { useEffect, useState } from 'react';
import { disablePush, enablePush, isPushOn, pushSupport } from '../ring/push';

// What B0SS may do on its own, plus access you granted along the way (GET/PATCH /permissions)
export default function PermissionsSection() {
  const run = useSettingsAction();
  const permissions = useAsync(() => api.permissions.get(), []);
  const [busyId, setBusyId] = useState(null);
  // Rows are coerced before render (permissionRows): a junk toggle value
  // reads as its safe default, never as permission, and a junk grant row
  // can never crash the panel or reach React as a child. A grant without
  // a usable id stays listed with revoke off.
  const toggles = permissionToggles(permissions.data, PERMISSION_TOGGLES);
  const grants = grantRows(permissions.data);
  const loadFailed = permissions.error && !permissions.data;

  // Optimistic: flip now, roll back if the server refuses. One flip at a
  // time per toggle, so a double-tap cannot race two PATCHes and roll
  // back over the newer value.
  const setToggle = async (id, value) => {
    if (busyId === id) return;
    setBusyId(id);
    permissions.setData((data) => withToggle(data, id, value));
    const ok = await run(() => api.permissions.update({ [id]: value }));
    if (!ok) permissions.setData((data) => withToggle(data, id, !value));
    setBusyId(null);
  };

  const revoke = async (grant) => {
    if (!grant.id || busyId === grant.id) return;
    setBusyId(grant.id);
    if (await run(() => api.permissions.revokeGrant(grant.id), t('permissions.revoked'))) {
      permissions.setData((data) => withoutGrant(data, grant.id));
    }
    setBusyId(null);
  };

  return (
    <>
      <SettingsSectionHeader title={t('settings.sections.permissions')} description={t('settings.descriptions.permissions')} />
      <SettingsGroup title={t('permissions.actions')} description={t('permissions.actionsHint')}>
        {permissions.isLoading ? (
          <Skeleton count={4} height={44} />
        ) : loadFailed ? (
          // A failed load must not pose as "approval off, nothing
          // granted": say so and offer retry.
          <ErrorState error={permissions.error} onRetry={permissions.reload} />
        ) : (
          toggles.map(({ id, checked }) => (
            <SettingsRow key={id} label={t(`permissions.toggles.${id}.label`)} hint={t(`permissions.toggles.${id}.hint`)}>
              <Toggle checked={checked} disabled={busyId === id} onChange={(value) => setToggle(id, value)} label={t(`permissions.toggles.${id}.label`)} />
            </SettingsRow>
          ))
        )}
      </SettingsGroup>

      <PushRow />

      <SettingsGroup title={t('permissions.grants')} description={t('permissions.grantsHint')}>
        {permissions.isLoading ? (
          <Skeleton count={2} height={44} />
        ) : loadFailed ? (
          <ErrorState error={permissions.error} onRetry={permissions.reload} />
        ) : grants.length === 0 ? (
          <SettingsNote>{t('permissions.noGrants')}</SettingsNote>
        ) : (
          grants.map((grant) => (
            <SettingsRow
              key={grant.key}
              label={grant.label}
              hint={grant.date ? t('permissions.grantedOn', { date: formatShortDate(grant.date) }) : undefined}
            >
              <Button size="sm" variant="ghost" disabled={!grant.id} isLoading={busyId === grant.id} onClick={() => revoke(grant)}>
                {t('settings.revoke')}
              </Button>
            </SettingsRow>
          ))
        )}
      </SettingsGroup>
    </>
  );
}

/** B0SS calling you with no tab open: Web Push, where the browser has it. */
function PushRow() {
  const run = useSettingsAction();
  const [publicKey, setPublicKey] = useState(undefined); // undefined = loading, null = off on the server
  const [isOn, setIsOn] = useState(false);
  const [support, setSupport] = useState(() => pushSupport());

  useEffect(() => {
    api.rings?.list().then((res) => setPublicKey(res.push?.publicKey ?? null)).catch(() => setPublicKey(null));
    isPushOn().then(setIsOn);
  }, []);

  const toggle = async () => {
    if (isOn) {
      if (await run(() => disablePush())) setIsOn(false);
      return;
    }
    const ok = await run(() => enablePush(publicKey));
    setSupport(pushSupport());
    if (ok) setIsOn(true);
  };

  const note = support === 'unsupported' ? t('ring.push.unsupported') : support === 'denied' ? t('ring.push.denied') : publicKey === null ? t('ring.push.off') : isOn ? t('ring.push.on') : null;
  const canToggle = publicKey && support !== 'unsupported' && support !== 'denied';
  return (
    <SettingsGroup title={t('ring.push.label')} description={t('ring.push.hint')}>
      <SettingsRow label={t('ring.push.label')} hint={note ?? undefined}>
        {canToggle ? (
          <Button size="sm" variant={isOn ? 'ghost' : 'secondary'} onClick={toggle}>
            {isOn ? t('ring.push.disable') : t('ring.push.enable')}
          </Button>
        ) : null}
      </SettingsRow>
    </SettingsGroup>
  );
}
