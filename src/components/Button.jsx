import Spinner from './Spinner';
import './Button.css';

/*
  variant: 'primary' | 'secondary' | 'ghost' | 'danger'
  size: 'sm' | 'md'
  Pass `icon` (an <Icon />) to show it before the label.
*/
export default function Button({
  variant = 'secondary',
  size = 'md',
  icon,
  isLoading = false,
  children,
  className = '',
  type = 'button',
  disabled,
  ...props
}) {
  return (
    <button
      type={type}
      className={`button button--${variant} button--${size} ${className}`}
      disabled={disabled || isLoading}
      aria-busy={isLoading || undefined}
      {...props}
    >
      {isLoading ? <Spinner size={16} /> : icon}
      {children && <span>{children}</span>}
    </button>
  );
}
