// A neutral monogram tile per platform. We don't ship third-party logos;
// swap in official assets here if you get the rights to use them.
const MONOGRAMS = { hackerone: 'h1', bugcrowd: 'bc', intigriti: 'in', yeswehack: 'yw', gmail: 'gm', whatsapp: 'wa', linkedin: 'li', instagram: 'ig', facebook: 'fb' };

export default function PlatformLogo({ platform, size = 40 }) {
  const label = MONOGRAMS[platform.id] ?? platform.name.slice(0, 2).toLowerCase();
  return (
    <span className={`platform-logo platform-logo--${platform.id}`} style={{ '--logo-size': `${size}px` }} aria-hidden="true">
      {label}
    </span>
  );
}
