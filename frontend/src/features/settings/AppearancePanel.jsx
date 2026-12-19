import Icon from '../../components/Icon';
import { COLOR_THEMES, FONT_SIZES, THEME_MODES } from '../../config/app';
import { useSettings } from '../../context/SettingsContext';
import { t } from '../../i18n';
import { SettingsGroup } from './SettingsBlocks';

const MODE_ICONS = Object.assign(Object.create(null), { light: 'sun', dark: 'moon', system: 'monitor' });

// Each choice group is one Tab stop. Arrow keys move and select as with native radios.
function groupProps(label) {
  return {
    role: 'radiogroup',
    'aria-label': label,
    onKeyDown(event) {
      const { key, target, currentTarget } = event;
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (!['Home', 'End', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(key)) return;
      const choices = [...currentTarget.querySelectorAll('[role="radio"]')];
      const index = choices.indexOf(target);
      if (index < 0) return;
      event.preventDefault();
      const step = key === 'ArrowLeft' || key === 'ArrowUp' ? -1 : 1;
      const next = key === 'Home' ? 0 : key === 'End' ? choices.length - 1 : (index + step + choices.length) % choices.length;
      choices[next].focus({ preventScroll: true });
      if (index !== next) choices[next].click();
    },
  };
}

/*
  Mode (light / dark / system), colour theme and text size. Changes apply
  instantly: SettingsContext writes data-theme / data-color / data-font-size
  on <html> and caches them so the next load paints without a flash.
*/
export default function AppearancePanel() {
  const { settings, updateSetting } = useSettings();

  return (
    <SettingsGroup title={t('settings.appearance')} description={t('settings.appearanceHint')}>
      <fieldset className="choice-set">
        <legend className="settings-row__label">{t('settings.mode')}</legend>
        <div className="mode-cards" {...groupProps(t('settings.mode'))}>
          {THEME_MODES.map((mode) => (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={settings.theme === mode}
              tabIndex={settings.theme === mode ? 0 : -1}
              className={`mode-card mode-card--${mode}`}
              onClick={() => updateSetting('theme', mode)}
            >
              <span className="mode-card__preview" aria-hidden="true">
                <span />
                <span />
              </span>
              <span className="mode-card__label">
                <Icon name={MODE_ICONS[mode]} size={15} />
                {t(`settings.modes.${mode}`)}
              </span>
            </button>
          ))}
        </div>
      </fieldset>

      <fieldset className="choice-set">
        <legend className="settings-row__label">{t('settings.colorTheme')}</legend>
        <div className="theme-swatches" {...groupProps(t('settings.colorTheme'))}>
          {COLOR_THEMES.map((theme) => (
            <button
              key={theme.id}
              type="button"
              role="radio"
              aria-checked={settings.colorTheme === theme.id}
              tabIndex={settings.colorTheme === theme.id ? 0 : -1}
              className="theme-swatch"
              onClick={() => updateSetting('colorTheme', theme.id)}
            >
              <span className="theme-swatch__chip" style={{ '--swatch-a': theme.swatch[0], '--swatch-b': theme.swatch[1] }} aria-hidden="true">
                {settings.colorTheme === theme.id && <Icon name="check" size={14} />}
              </span>
              <span className="theme-swatch__label">{t(theme.labelKey)}</span>
            </button>
          ))}
        </div>
      </fieldset>

      <fieldset className="choice-set">
        <legend className="settings-row__label">{t('settings.fontSize')}</legend>
        <div className="segmented" {...groupProps(t('settings.fontSize'))}>
          {FONT_SIZES.map((size) => (
            <button key={size} type="button" role="radio" aria-checked={settings.fontSize === size}
              tabIndex={settings.fontSize === size ? 0 : -1} className="segmented__item" onClick={() => updateSetting('fontSize', size)}>
              {t(`settings.fontSizes.${size}`)}
            </button>
          ))}
        </div>
      </fieldset>
    </SettingsGroup>
  );
}
