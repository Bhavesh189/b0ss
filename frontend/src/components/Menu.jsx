import { useEffect, useId, useRef, useState } from 'react';
import Icon from './Icon';
import IconButton from './IconButton';
import './Menu.css';

/*
  A small dropdown menu.
  items: [{ label, icon, onSelect, tone?: 'danger' }]
*/
export default function Menu({ label, icon = 'more', items }) {
  const [isOpen, setIsOpen] = useState(false);
  const rootRef = useRef(null);
  const menuId = useId();

  useEffect(() => {
    if (!isOpen) return undefined;
    const close = (event) => {
      if (event.type === 'keydown' && event.key !== 'Escape') return;
      if (event.type === 'pointerdown' && rootRef.current?.contains(event.target)) return;
      setIsOpen(false);
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', close);
    rootRef.current?.querySelector('[role="menuitem"]')?.focus({ preventScroll: true });
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', close);
    };
  }, [isOpen]);

  // Arrow keys move between items
  const handleKeyDown = (event) => {
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    const options = [...rootRef.current.querySelectorAll('[role="menuitem"]')];
    const index = options.indexOf(document.activeElement);
    const next = event.key === 'ArrowDown' ? index + 1 : index - 1;
    options[(next + options.length) % options.length]?.focus({ preventScroll: true });
  };

  return (
    <div className="menu" ref={rootRef}>
      <IconButton
        icon={icon}
        label={label}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-controls={menuId}
        onClick={() => setIsOpen((open) => !open)}
        isActive={isOpen}
      />
      {isOpen && (
        <div className="menu__popover" role="menu" id={menuId} onKeyDown={handleKeyDown}>
          {items.map((item) => (
            <button
              key={item.label}
              role="menuitem"
              className={`menu__item ${item.tone === 'danger' ? 'menu__item--danger' : ''}`}
              onClick={() => {
                setIsOpen(false);
                item.onSelect();
              }}
            >
              {item.icon && <Icon name={item.icon} size={16} />}
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
