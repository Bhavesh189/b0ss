import * as Switch from '@radix-ui/react-switch';
import './Toggle.css';

// On/off switch (Radix Switch: keyboard, focus and ARIA handled for us)
export default function Toggle({ checked, onChange, label, disabled = false, id }) {
  return (
    <Switch.Root id={id} className="toggle" checked={checked} onCheckedChange={onChange} aria-label={label} disabled={disabled}>
      <Switch.Thumb className="toggle__thumb" />
    </Switch.Root>
  );
}
