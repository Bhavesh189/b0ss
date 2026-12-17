/*
  AvatarPicker.jsx (Cycle 22)
  ---------------------------------------------------------------------------
  Settings -> Voice & Avatar: change B0SS's avatar for this user.
  "Change avatar" drops "Change avatar to " into the chat composer
  (Bhavesh's flow — describe it there, or attach an image); uploading
  here makes options immediately. Picking an option activates it on
  every surface; reset returns to the default hooded grey bot. The
  name is always B0SS and is shown as such, never editable.
*/
import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ROUTES } from '../../config/app';
import { t } from '../../i18n';
import { useToast } from '../../context/ToastContext';
import { dropComposerDraft } from '../chat/composerDraftStore';
import { CHANGE_AVATAR_DRAFT, generationNote, latestOptions, optionLabel } from './avatarChangeLogic';
import {
  pickAvatarOption, resetAvatarImage, uploadAvatarOptions, useB0ssAvatar,
} from './avatarImageStore';
import './AvatarPicker.css';

export default function AvatarPicker() {
  const { view, optionUrls } = useB0ssAvatar();
  const toast = useToast();
  const navigate = useNavigate();
  const fileRef = useRef(null);
  const [busy, setBusy] = useState(false);
  const options = latestOptions(view);
  const generation = generationNote(view);
  const hasCustom = Boolean(view?.active);

  const run = async (fn, successKey) => {
    setBusy(true);
    try {
      await fn();
      if (successKey) toast.success(t(successKey));
    } catch (error) {
      toast.error(error?.message || t('voice.avatarFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="avatar-picker">
      <p className="avatar-picker__name">
        {t('voice.avatarName')}: <strong>B0SS</strong>
        <span className="avatar-picker__name-hint">{t('voice.avatarNameHint')}</span>
      </p>

      <div className="avatar-picker__actions">
        <button
          type="button"
          className="button button--primary"
          onClick={() => {
            dropComposerDraft(CHANGE_AVATAR_DRAFT);
            navigate(ROUTES.home);
          }}
        >
          {t('voice.avatarChange')}
        </button>
        <button type="button" className="button" disabled={busy} onClick={() => fileRef.current?.click()}>
          {t('voice.avatarUpload')}
        </button>
        {hasCustom && (
          <button
            type="button"
            className="button"
            disabled={busy}
            onClick={() => run(resetAvatarImage, 'voice.avatarResetDone')}
          >
            {t('voice.avatarReset')}
          </button>
        )}
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          hidden
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) run(() => uploadAvatarOptions(file), 'voice.avatarOptionsReady');
          }}
        />
      </div>

      {!generation.configured && (
        <p className="avatar-picker__note">{t('voice.avatarGenOff')}</p>
      )}
      {generation.configured && generation.tokenCostPerOption != null && (
        <p className="avatar-picker__note">
          {t('voice.avatarGenCost', { cost: generation.tokenCostPerOption })}
        </p>
      )}

      {options.length > 0 && (
        <>
          <p className="avatar-picker__note">{t('voice.avatarPickHint')}</p>
          <div className="avatar-picker__options" role="listbox" aria-label={t('voice.avatarOptions')}>
            {options.map((option) => (
              <button
                key={option.id}
                type="button"
                role="option"
                aria-selected={view?.active?.optionId === option.id}
                className="avatar-picker__option"
                disabled={busy}
                onClick={() => run(() => pickAvatarOption(option.id), 'voice.avatarSetDone')}
              >
                {optionUrls[option.id]
                  ? <img src={optionUrls[option.id]} alt={optionLabel(option)} />
                  : <span className="avatar-picker__option-fallback">{optionLabel(option)}</span>}
                <span>{optionLabel(option)}</span>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
