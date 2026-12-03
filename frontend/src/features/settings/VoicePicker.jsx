import { useEffect, useMemo, useState } from 'react';
import { subscribe as subscribeEngine } from '../voiceEngine/voiceEngine';
import Icon from '../../components/Icon';
import Skeleton from '../../components/Skeleton';
import { EmptyState } from '../../components/StateMessage';
import { useToast } from '../../context/ToastContext';
import { useVoicePlayer, useVoices } from '../../hooks/useVoices';
import { t } from '../../i18n';
import { errorMessage } from '../../utils/errors';
import { GENDER_FILTERS, LANGUAGE_FILTERS, SOURCE_FILTERS, describeLocale, filterVoices, regionName, regionsOf } from './voiceFilters';

/*
  Every free voice available: open-source voices from the server (Kokoro,
  Piper) plus all voices this device's browser offers. Filter, search,
  preview, pick. `value` is the prefixed id saved in settings.voiceId.
*/
export default function VoicePicker({ value, onChange }) {
  const toast = useToast();
  const voices = useVoices();
  const player = useVoicePlayer();
  const [filters, setFilters] = useState({ language: 'all', gender: 'all', source: 'all', region: 'all', query: '' });
  const setFilter = (key) => (next) => setFilters((current) => ({ ...current, [key]: next }));

  const regions = useMemo(() => regionsOf(voices.items), [voices.items]);
  const visible = useMemo(() => filterVoices(voices.items, filters), [voices.items, filters]);
  // Nothing picked yet: B0SS's own default voice (when the server has it) shows as chosen
  const selectedId = value ?? voices.items.find((voice) => voice.isDefault)?.id ?? null;
  const hasOpenSource = voices.items.some((voice) => voice.source === 'open-source');

  const preview = async (voice) => {
    if (player.playingId === voice.id) return player.stop();
    try {
      await player.play(voice);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  const engine = useEngineStatus();
  const hasNatural = voices.items.some(isNaturalVoice);

  if (voices.isLoading) return <Skeleton count={4} height={56} />;
  const engineLine = (
    <p className="settings-note voice-picker__engine" aria-live="polite">
      {t('voice.engine.label')}: {t(`voice.engine.${engine.key}`, { progress: engine.progress })}
    </p>
  );
  if (voices.items.length === 0)
    return (
      <>
        <EmptyState icon="voice" title={t('voice.noneTitle')} description={t('voice.noneBody')} />
        {engineLine}
      </>
    );

  return (
    <div className="voice-picker">
      <div className="voice-picker__search">
        <Icon name="search" size={16} />
        <input type="search" className="input" placeholder={t('voice.search')} aria-label={t('voice.search')} value={filters.query} onChange={(event) => setFilter('query')(event.target.value)} />
      </div>

      <ChipRow label={t('voice.language')} options={LANGUAGE_FILTERS} value={filters.language} onChange={setFilter('language')} labelOf={(id) => t(`voice.languages.${id}`)} />
      <ChipRow label={t('voice.gender')} options={GENDER_FILTERS} value={filters.gender} onChange={setFilter('gender')} labelOf={(id) => t(`voice.genders.${id}`)} />
      {regions.length > 1 && (
        <ChipRow label={t('voice.region')} options={['all', ...regions]} value={filters.region} onChange={setFilter('region')} labelOf={(id) => (id === 'all' ? t('voice.all') : regionName(id))} />
      )}
      {hasOpenSource && (
        <ChipRow label={t('voice.source')} options={SOURCE_FILTERS} value={filters.source} onChange={setFilter('source')} labelOf={(id) => t(`voice.sources.${id}`)} />
      )}

      <p className="voice-picker__count">{t('voice.count', { count: visible.length })}</p>
      {!hasNatural && <p className="settings-note">{t('voice.edgeHint')}</p>}
      {engineLine}

      {visible.length === 0 ? (
        <p className="settings-note">{t('voice.noMatch')}</p>
      ) : (
        <ul className="voice-list" role="radiogroup" aria-label={t('voice.title')}>
          {visible.map((voice) => (
            <li key={voice.id} className={`voice-row ${selectedId === voice.id ? 'voice-row--selected' : ''}`}>
              <button type="button" role="radio" aria-checked={selectedId === voice.id} className="voice-row__pick" onClick={() => onChange(voice.id)}>
                <span className="voice-row__radio" aria-hidden="true" />
                <span className="voice-row__text">
                  <span className="voice-row__name">{voice.name}</span>
                  <span className="voice-row__meta">
                    {[describeLocale(voice.locale), voice.gender && t(`voice.genders.${voice.gender}`), voice.accent].filter(Boolean).join(' · ')}
                  </span>
                </span>
                <span className="voice-row__tags">
                  {isNaturalVoice(voice) && <span className="tag tag--accent">{t('voice.natural')}</span>}
                  {voice.hinglishCapable && <span className="tag">Hinglish</span>}
                  <span className={`tag ${voice.source === 'open-source' ? 'tag--accent' : ''}`}>{t(`voice.sources.${voice.source}`)}</span>
                </span>
              </button>
              <button
                type="button"
                className="voice-row__preview"
                onClick={() => preview(voice)}
                aria-label={t(player.playingId === voice.id ? 'voice.stopPreview' : 'voice.preview', { name: voice.name })}
              >
                <Icon name={player.playingId === voice.id ? 'stop' : 'play'} size={15} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ChipRow({ label, options, value, onChange, labelOf }) {
  return (
    <div className="chip-row" role="radiogroup" aria-label={label}>
      <span className="chip-row__label">{label}</span>
      {options.map((option) => (
        <button key={option} type="button" role="radio" aria-checked={value === option} className="chip" onClick={() => onChange(option)}>
          {labelOf(option)}
        </button>
      ))}
    </div>
  );
}

/** Neural voices (Edge "Online (Natural)" and similar) sound the most human. */
const isNaturalVoice = (voice) => /\b(online|natural|neural)\b/i.test(voice?.name ?? '');

/** One small line about the on-device models; no buttons, no prompts. */
function useEngineStatus() {
  const [st, setSt] = useState({ listen: 'idle', progress: 0 });
  useEffect(() => subscribeEngine(setSt), []);
  const key = ['loading', 'ready', 'cached', 'error', 'off'].includes(st.listen) ? st.listen : 'idle';
  return { key, progress: st.progress ?? 0 };
}
