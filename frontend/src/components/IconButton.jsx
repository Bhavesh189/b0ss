import Icon from './Icon';
import './IconButton.css';

// A square, icon-only button. `label` is required: it becomes the aria-label and tooltip.
export default function IconButton({ icon, label, size = 18, isActive = false, className = '', as: Tag = 'button', ...props }) {
  return (
    <Tag
      {...(Tag === 'button' && { type: 'button' })}
      className={`icon-button ${isActive ? 'icon-button--active' : ''} ${className}`}
      aria-label={label}
      title={label}
      {...props}
    >
      <Icon name={icon} size={size} />
    </Tag>
  );
}
