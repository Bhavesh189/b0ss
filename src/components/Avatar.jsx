import { initials } from '../utils/format';
import './Avatar.css';

export default function Avatar({ name, src, size = 32 }) {
  return (
    <span className="avatar" style={{ '--avatar-size': `${size}px` }} aria-hidden="true">
      {src ? <img src={src} alt="" /> : initials(name)}
    </span>
  );
}
