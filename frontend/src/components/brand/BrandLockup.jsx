import BrandMark from './BrandMark';
import Wordmark from './Wordmark';
import './Brand.css';

/*
  The full B0SS logo: the hooded head + the "B0SS" wordmark (letters follow
  the text colour, the slashed zero is lime). Use where a wide logo fits.
  layout: 'row' (head left of the name) | 'stacked' (head above the name)
*/
export default function BrandLockup({ size = 32, layout = 'row', label = 'B0SS', className = '' }) {
  const wordHeight = layout === 'stacked' ? Math.round(size * 0.42) : Math.round(size * 0.56);
  return (
    <span className={`brand-lockup brand-lockup--${layout} ${className}`.trim()}>
      <BrandMark size={size} />
      <Wordmark height={wordHeight} label={label} />
    </span>
  );
}
