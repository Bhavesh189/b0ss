import { BRAND } from '../../config/app';
import { MARKS } from './marks';
import './Brand.css';

/*
  The B0SS logo mark.
  state: 'idle' | 'thinking' | 'listening' | 'speaking'. Anything but idle
  animates the accent (the eyes blink, breathe or "talk").
*/
export default function BrandMark({ size = 28, state = 'idle', variant = BRAND.mark, className = '' }) {
  const Mark = MARKS[variant] ?? MARKS.hood;
  return (
    <svg
      className={`brand-mark brand-mark--${state} ${className}`}
      width={size}
      height={size}
      viewBox="0 0 32 32"
      aria-hidden="true"
      focusable="false"
    >
      <Mark />
    </svg>
  );
}
