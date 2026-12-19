import Icon from '../../components/Icon';
import { COLOR_THEMES, FONT_SIZES, THEME_MODES } from '../../config/app';
import { useSettings } from '../../context/SettingsContext';
import { t } from '../../i18n';
import { SettingsGroup } from './SettingsBlocks';

const MODE_ICONS = Object.assign(Object.create(null), { light: 'sun', dark: 'moon', system: 'monitor' });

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
        <div className="mode-cards" role="radiogroup">
          {THEME_MODES.map((mode) => (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={settings.theme === mode}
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
        <div className="theme-swatches" role="radiogroup">
          {COLOR_THEMES.map((theme) => (
            <button
              key={theme.id}
              type="button"
              role="radio"
              aria-checked={settings.colorTheme === theme.id}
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
        <div className="segmented" role="radiogroup">
          {FONT_SIZES.map((size) => (
            <button key={size} type="button" role="radio" aria-checked={settings.fontSize === size} className="segmented__item" onClick={() => updateSetting('fontSize', size)}>
              {t(`settings.fontSizes.${size}`)}
            </button>
          ))}
        </div>
      </fieldset>
    </SettingsGroup>
  );
}
