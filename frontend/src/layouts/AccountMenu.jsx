import * as Menu from '@radix-ui/react-dropdown-menu';
import { useNavigate } from 'react-router-dom';
import Avatar from '../components/Avatar';
import Icon from '../components/Icon';
import Kbd from '../components/Kbd';
import { ROUTES } from '../config/app';
import { useAuth } from '../context/AuthContext';
import { env } from '../config/env';
import { t } from '../i18n';
import { clearControlToken } from '../features/admin/controlApi';
import { useTokenUsage } from '../features/usage/useTokenUsage';
import './AccountMenu.css';

/*
  The profile button at the bottom of the sidebar. Opens a menu with
  account destinations; Log out sits at the bottom, separated.
*/
export default function AccountMenu({ collapsed = false, onOpenShortcuts }) {
  const navigate = useNavigate();
  const { user, logout, status, isGuestAccount } = useAuth();
  // Standby = pre-launch placeholder user; isGuestAccount = a real guest account
  const isPreview = env.isStandby;
  const displayName = user?.name || (isPreview ? t('account.guest') : t('account.you'));
  const meta = isGuestAccount ? t('guest.notSaved') : user?.email || (isPreview ? t('account.preLaunch') : t('nav.settings'));

  const usage = useTokenUsage(status === 'signed-in' && !isPreview);
  const percent = usage?.unlimited ? null : usage?.percentUsed;

  const items = [
    { icon: 'settings', label: t('nav.settings'), run: () => navigate(ROUTES.settings) },
    { icon: 'chart', label: t('account.seeUsage'), run: () => navigate(ROUTES.usage), meter: percent },
    { icon: 'wallet', label: t('settings.sections.wallet'), run: () => navigate(ROUTES.settingsSection('wallet')) },
    { icon: 'armory', label: t('nav.armory'), run: () => navigate(ROUTES.armory) },
    // Only accounts listed in the server's ADMIN_EMAILS get isAdmin
    ...(user?.isAdmin ? [{ icon: 'monitor', label: 'Admin', run: () => navigate(ROUTES.admin) }] : []),
  ];
  const helpItems = [
    { icon: 'keyboard', label: t('account.shortcuts'), run: onOpenShortcuts, hint: '?' },
    { icon: 'help', label: t('account.help'), run: () => navigate(ROUTES.settingsSection('help')) },
    { icon: 'issue', label: t('account.reportIssue'), run: () => navigate(`${ROUTES.settingsSection('help')}?form=issue`) },
    { icon: 'legal', label: t('account.legal'), run: () => navigate(ROUTES.settingsSection('legal')) },
  ];

  return (
    <Menu.Root>
      <Menu.Trigger className={`account-trigger ${collapsed ? 'account-trigger--rail' : ''}`} aria-label={t('account.menu')}>
        <Avatar name={displayName} src={user?.avatarUrl} size={collapsed ? 40 : 34} />
        {!collapsed && (
          <>
            <span className="account-trigger__text">
              <span className="account-trigger__name">
                {displayName}
                {isGuestAccount && <span className="guest-badge">{t('guest.badge')}</span>}
              </span>
              <span className="account-trigger__meta">{meta}</span>
            </span>
            <Icon name="more" size={16} className="account-trigger__more" />
          </>
        )}
      </Menu.Trigger>

      <Menu.Portal>
        <Menu.Content className="dropdown account-menu" side={collapsed ? 'right' : 'top'} align="start" sideOffset={8} collisionPadding={12}>
          <div className="account-menu__header">
            <Avatar name={displayName} src={user?.avatarUrl} size={36} />
            <span className="account-menu__identity">
              <span className="account-menu__name">{displayName}</span>
              <span className="account-menu__email">{isGuestAccount ? t('guest.notSaved') : user?.email || t('account.preLaunchBody')}</span>
            </span>
          </div>
          {isGuestAccount && (
            <>
              <Menu.Separator className="dropdown__separator" />
              <MenuItem icon="key" label={t('guest.save')} run={() => navigate(ROUTES.settingsSection('general'))} tone="accent" />
            </>
          )}
          <Menu.Separator className="dropdown__separator" />
          {items.map((item) => (
            <MenuItem key={item.label} {...item} />
          ))}
          <Menu.Separator className="dropdown__separator" />
          {helpItems.map((item) => (
            <MenuItem key={item.label} {...item} />
          ))}
          {/* Guests may log out too: "Continue as guest" on this device brings the same account back */}
          {!isPreview && status === 'signed-in' && (
            <>
              <Menu.Separator className="dropdown__separator" />
              <MenuItem icon="logout" label={t('settings.signOut')} run={() => { clearControlToken(); logout(); }} tone="danger" />
            </>
          )}
          {isPreview && (
            <>
              <Menu.Separator className="dropdown__separator" />
              <MenuItem icon="user" label={t('auth.signIn')} run={() => navigate(ROUTES.login)} />
            </>
          )}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

function MenuItem({ icon, label, run, hint, tone, meter }) {
  return (
    <Menu.Item className={`dropdown__item ${tone ? `dropdown__item--${tone}` : ''}`} onSelect={run}>
      <Icon name={icon} size={16} />
      <span>{label}</span>
      {hint && <Kbd>{hint}</Kbd>}
      {typeof meter === 'number' && (
        <span className={`account-menu__meter ${meter >= 90 ? 'is-high' : ''}`} aria-label={t('account.percentUsed', { percent: meter })}>
          <span className="account-menu__meter-bar"><span style={{ width: `${Math.min(100, meter)}%` }} /></span>
          {Math.round(meter)}%
        </span>
      )}
    </Menu.Item>
  );
}
