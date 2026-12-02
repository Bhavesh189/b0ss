import IconButton from '../components/IconButton';
import { t } from '../i18n';
import './MobileTopBar.css';

/*
  Phones: no top bar. Just one floating button on the left that opens the
  drawer. The avatar DP floats on the right (in the chat header), and
  search / notifications live in the drawer.
*/
export default function MobileTopBar({ onMenuClick }) {
  return (
    <div className="mobile-menu-fab">
      <IconButton icon="menu" label={t('nav.openMenu')} onClick={onMenuClick} />
    </div>
  );
}
