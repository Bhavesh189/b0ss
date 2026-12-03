import { useEffect } from 'react';
import { useAuth } from '../context/AuthContext';
import { api } from '../services';
import { getDeviceId } from '../services/http/deviceId';
import { deviceLabel, pickReportedVoices } from '../utils/deviceVoices';

const REPORT_DELAY_MS = 1500;

/*
  Tells the server which speech voices this browser has, so when the user says
  "change your voice" B0SS can suggest voices that really exist here (its
  list_device_voices tool reads this). Sent once the voices load and again if
  the list changes; nothing is sent before sign-in. The chosen voice comes back
  as a normal settings change, which SettingsContext already applies live.
*/
export function useReportDeviceVoices() {
  const { status } = useAuth();

  useEffect(() => {
    const synth = typeof window !== 'undefined' ? window.speechSynthesis : null;
    if (status !== 'signed-in' || !synth?.getVoices) return undefined;
    let lastSent = '';
    let timer = null;

    const report = () => {
      const voices = pickReportedVoices(synth.getVoices());
      if (voices.length === 0) return; // voices not loaded yet; voiceschanged will fire
      const fingerprint = voices.map((voice) => voice.voiceURI).join('|');
      if (fingerprint === lastSent) return;
      lastSent = fingerprint;
      api.voices.reportDevice({ deviceId: getDeviceId(), label: deviceLabel(navigator.userAgent), voices }).catch(() => {
        lastSent = ''; // try again on the next change
      });
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(report, REPORT_DELAY_MS);
    };

    synth.addEventListener?.('voiceschanged', schedule);
    schedule();
    return () => {
      clearTimeout(timer);
      synth.removeEventListener?.('voiceschanged', schedule);
    };
  }, [status]);
}
