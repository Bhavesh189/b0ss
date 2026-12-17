import * as Menu from '@radix-ui/react-dropdown-menu';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import Avatar from '../components/Avatar';
import Icon from '../components/Icon';
import Kbd from '../components/Kbd';
import { ROUTES } from '../config/app';
import { useAuth } from '../context/AuthContext';
import { env } from '../config/env';
import { t } from '../i18n';
import { useTokenUsage } from '../features/usage/useTokenUsage';
import { useMediaQuery } from '../hooks/useMediaQuery';
import './AccountMenu.css';

/*
  The profile button at the bottom of the sidebar. Opens a menu with
  account destinations; Log out sits at the bottom, separated.

  Desktop: a dropdown beside the button. Phones (<= 760px, the button lives
  in the drawer): the SAME items open as a bottom sheet over the drawer. A
  dropdown there was a bug: its modal layer swallowed the tap and the tap
  fell through to the drawer's backdrop, closing the drawer instead.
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
    // Admins only (Google-verified owner or granted admin; the server decides isAdmin)
    ...(user?.isAdmin ? [{ icon: 'admin', label: 'Admin', run: () => navigate(ROUTES.admin) }] : []),
  ];
  const helpItems = [
    { icon: 'keyboard', label: t('account.shortcuts'), run: onOpenShortcuts, hint: '?' },
    { icon: 'help', label: t('account.help'), run: () => navigate(ROUTES.settingsSection('help')) },
    { icon: 'issue', label: t('account.reportIssue'), run: () => navigate(`${ROUTES.settingsSection('help')}?form=issue`) },
    { icon: 'legal', label: t('account.legal'), run: () => navigate(ROUTES.settingsSection('legal')) },
  ];

  const isPhone = useMediaQuery('(max-width: 760px)');
  const header = { displayName, avatarUrl: user?.avatarUrl, email: isGuestAccount ? t('guest.notSaved') : user?.email || t('account.preLaunchBody') };
  const extra = [
    ...(isGuestAccount ? [{ icon: 'key', label: t('guest.save'), run: () => navigate(ROUTES.settingsSection('general')), tone: 'accent' }] : []),
  ];
  const endItems = !isPreview && status === 'signed-in'
    ? [{ icon: 'logout', label: t('settings.signOut'), run: () => logout(), tone: 'danger' }]
    : isPreview
      ? [{ icon: 'user', label: t('auth.signIn'), run: () => navigate(ROUTES.login) }]
      : [];

  const trigger = (
    <>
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
    </>
  );

  if (isPhone) {
    return <PhoneAccountSheet trigger={trigger} collapsed={collapsed} header={header} groups={[extra, items, helpItems, endItems]} />;
  }

  return (
    <Menu.Root>
      <Menu.Trigger className={`account-trigger ${collapsed ? 'account-trigger--rail' : ''}`} aria-label={t('account.menu')} onPointerDown={markPointer} onKeyDown={clearPointer}>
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
              <MenuItem icon="logout" label={t('settings.signOut')} run={() => logout()} tone="danger" />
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

/* Phones: the account menu as a bottom sheet (same items as desktop). */
function PhoneAccountSheet({ trigger, collapsed, header, groups }) {
  const [open, setOpen] = useState(false);
  const sheetRef = useRef(null);
  const buttonRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation(); // Escape closes the sheet, not the drawer under it
      setOpen(false);
      buttonRef.current?.focus({ preventScroll: true });
    };
    window.addEventListener('keydown', onKey, true);
    sheetRef.current?.querySelector('button')?.focus({ preventScroll: true });
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);

  const choose = (run) => {
    setOpen(false);
    run?.();
  };
  // Taps inside the sheet must never reach the drawer (swipe / backdrop handlers)
  const stop = (event) => event.stopPropagation();

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={`account-trigger ${collapsed ? 'account-trigger--rail' : ''}`}
        aria-label={t('account.menu')}
        aria-haspopup="dialog"
        aria-expanded={open}
        onPointerDown={markPointer}
        onKeyDown={clearPointer}
        onClick={(event) => {
          event.stopPropagation();
          setOpen(true);
        }}
      >
        {trigger}
      </button>
      {open &&
        createPortal(
          <div className="account-sheet" onClick={stop} onTouchStart={stop} onTouchMove={stop} onTouchEnd={stop} onPointerDown={stop}>
            <div className="account-sheet__backdrop" onClick={() => setOpen(false)} />
            <div ref={sheetRef} className="account-sheet__panel" role="dialog" aria-modal="true" aria-label={t('account.menu')}>
              <span className="account-sheet__grabber" aria-hidden="true" />
              <div className="account-menu__header">
                <Avatar name={header.displayName} src={header.avatarUrl} size={40} />
                <span className="account-menu__identity">
                  <span className="account-menu__name">{header.displayName}</span>
                  <span className="account-menu__email">{header.email}</span>
                </span>
              </div>
              {groups
                .filter((group) => group.length)
                .map((group, index) => (
                  <div key={index} className="account-sheet__group">
                    {group.map((item) => (
                      <button key={item.label} type="button" className={`account-sheet__item ${item.tone ? `dropdown__item--${item.tone}` : ''}`} onClick={() => choose(item.run)}>
                        <Icon name={item.icon} size={18} />
                        <span>{item.label}</span>
                        {typeof item.meter === 'number' && <span className="account-sheet__meta">{Math.round(item.meter)}%</span>}
                      </button>
                    ))}
                  </div>
                ))}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

/** Remember that the last press on the trigger was a pointer (see AccountMenu.css). */
function markPointer(event) {
  event.currentTarget.setAttribute('data-pointer', '');
}
function clearPointer(event) {
  event.currentTarget.removeAttribute('data-pointer');
}
