import './Button.css';

/*
  variant: 'primary' | 'secondary' | 'ghost'
  Pass `icon` (an <Icon />) to show it before the label.
*/
export default function Button({ variant = 'secondary', icon, children, className = '', ...props }) {
  return (
    <button type="button" className={`button button--${variant} ${className}`} {...props}>
      {icon}
      {children && <span>{children}</span>}
    </button>
  );
}
