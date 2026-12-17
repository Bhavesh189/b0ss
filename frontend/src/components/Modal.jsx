import { useEffect, useId, useRef } from 'react';
import IconButton from './IconButton';
import { t } from '../i18n';
import './Modal.css';

/*
  Built on the native <dialog>, so focus trapping, Escape and the
  top layer come from the browser.

  <Modal isOpen={open} onClose={close} title="New goal" footer={<Button>Save</Button>}>…</Modal>
*/
export default function Modal({ isOpen, onClose, title, description, children, footer, size = 'md' }) {
  const dialogRef = useRef(null);
  const titleId = useId();
  const descriptionId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog?.showModal) return;
    if (isOpen && !dialog.open) {
      dialog.showModal();
      // Focus the panel, not the first field: auto-focusing an input pops
      // the phone keyboard over the dialog (e.g. over the UPI QR code).
      dialog.querySelector('.modal__panel')?.focus({ preventScroll: true });
    }
    if (!isOpen && dialog.open) dialog.close();
  }, [isOpen]);

  // Clicking the backdrop (the dialog element itself, outside the panel) closes it
  const handleClick = (event) => {
    if (event.target === dialogRef.current) onClose();
  };

  return (
    <dialog
      ref={dialogRef}
      className={`modal modal--${size}`}
      onClose={onClose}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={handleClick}
      aria-labelledby={titleId}
      aria-describedby={description ? descriptionId : undefined}
    >
      {isOpen && (
        <div className="modal__panel" tabIndex={-1}>
          <header className="modal__header">
            <div>
              <h2 id={titleId}>{title}</h2>
              {description && <p id={descriptionId} className="modal__description">{description}</p>}
            </div>
            <IconButton icon="close" label={t('common.close')} onClick={onClose} />
          </header>
          {children && <div className="modal__body">{children}</div>}
          {footer && <footer className="modal__footer">{footer}</footer>}
        </div>
      )}
    </dialog>
  );
}
