/*
  CallDeviceControls — what the browser allows a web call to do with the
  device (see callDevice.js for the honest list of limits):
    - useCallDevice(isLive): screen kept awake during the call; proximity
      black-out only where a real proximity sensor is exposed.
    - <ProximityShield/>: the black screen near the ear (ignores taps).
    - <OutputPicker/>: choose where B0SS's voice plays (laptop speakers,
      headphones…), shown only where the browser can switch outputs and
      there is more than one to choose.
*/
import { useCallback, useEffect, useRef, useState } from 'react';
import Icon from '../../components/Icon';
import { t } from '../../i18n';
import { createWakeLock, outputChoices, outputSupport, watchProximity } from './callDevice';
import './CallVoicePicker.css';

/** Screen awake + proximity, for as long as the call is live. */
export function useCallDevice(isLive) {
  const [isNear, setIsNear] = useState(false);
  useEffect(() => {
    if (!isLive) return undefined;
    const lock = createWakeLock();
    lock.start();
    const stopProximity = watchProximity(setIsNear);
    return () => {
      lock.stop();
      stopProximity();
      setIsNear(false);
    };
  }, [isLive]);
  return { isNear };
}

/** Phone at the ear (only where the browser reports it): black, no taps. */
export function ProximityShield({ isNear }) {
  const [dismissed, setDismissed] = useState(false);
  // Never a trap: the shield auto-dismisses after 10 s (the sensor can
  // stick), and it never covers the control bar at the bottom — End/Mute
  // stay tappable even while it is up.
  useEffect(() => {
    if (!isNear) {
      setDismissed(false);
      return undefined;
    }
    const timer = setTimeout(() => setDismissed(true), 10000);
    return () => clearTimeout(timer);
  }, [isNear]);
  if (!isNear || dismissed) return null;
  const swallow = (event) => {
    event.preventDefault();
    event.stopPropagation();
  };
  return <div className="call-shield" aria-hidden="true" onPointerDown={swallow} onClick={swallow} onTouchStart={swallow} />;
}

export function OutputPicker({ value, onChange }) {
  const [choices, setChoices] = useState([]);
  const [isOpen, setIsOpen] = useState(false);
  const ref = useRef(null);
  const support = useRef(outputSupport()).current;

  const refresh = useCallback(async () => {
    const md = navigator.mediaDevices;
    if (!md?.enumerateDevices) return;
    try {
      setChoices(outputChoices(await md.enumerateDevices(), support));
    } catch {
      setChoices([]);
    }
  }, [support]);

  useEffect(() => {
    refresh();
    const md = navigator.mediaDevices;
    md?.addEventListener?.('devicechange', refresh);
    return () => md?.removeEventListener?.('devicechange', refresh);
  }, [refresh]);

  useEffect(() => {
    if (!isOpen) return undefined;
    const onDown = (event) => !ref.current?.contains(event.target) && setIsOpen(false);
    const onKey = (event) => event.key === 'Escape' && setIsOpen(false);
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [isOpen]);

  // Firefox: the browser's own output chooser
  const pickWithBrowser = async () => {
    try {
      const device = await navigator.mediaDevices.selectAudioOutput();
      if (device?.deviceId) onChange(device.deviceId);
    } catch {
      /* dismissed */
    }
  };

  const canPick = support.picker && (support.mediaSink || support.contextSink);
  if (!choices.length && !canPick) return null; // nothing the browser can switch

  const current = choices.find((c) => c.id === value) ?? choices[0];
  return (
    <div className="call-output" ref={ref}>
      <button
        type="button"
        className="call-output__chip"
        aria-haspopup={choices.length ? 'listbox' : undefined}
        aria-expanded={choices.length ? isOpen : undefined}
        onClick={() => (choices.length ? setIsOpen((open) => !open) : pickWithBrowser())}
      >
        <Icon name="audioOutput" size={14} />
        <span className="call-output__label">{current?.label ?? t('call.output.choose')}</span>
      </button>
      {isOpen && (
        <div className="call-voice__panel call-voice__panel--popover call-output__panel" role="listbox" aria-label={t('call.output.title')}>
          <p className="call-voice__title">{t('call.output.title')}</p>
          <p className="call-voice__hint">{t('call.output.hint')}</p>
          <ul className="call-voice__list">
            {choices.map((c) => (
              <li key={c.id} className={`call-voice__row ${c.id === current?.id ? 'call-voice__row--on' : ''}`}>
                <button
                  type="button"
                  role="option"
                  aria-selected={c.id === current?.id}
                  className="call-voice__pick"
                  onClick={() => {
                    onChange(c.id === 'default' ? null : c.id);
                    setIsOpen(false);
                  }}
                >
                  <span className="call-voice__name">{c.label}</span>
                  {c.id === current?.id && <Icon name="check" size={16} className="call-voice__check" />}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
