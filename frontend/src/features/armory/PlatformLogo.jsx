import { logoView } from './armoryRows';

// A neutral monogram tile per platform (see logoView in armoryRows).
export default function PlatformLogo({ platform, size = 40 }) {
  const { monogram, classId } = logoView(platform);
  return (
    <span className={classId ? `platform-logo platform-logo--${classId}` : 'platform-logo'} style={{ '--logo-size': `${size}px` }} aria-hidden="true">
      {monogram}
    </span>
  );
}
