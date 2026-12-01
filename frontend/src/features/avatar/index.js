/*
  Barrel for the avatar feature, so callers can write:
    import Avatar, { AvatarDock, setAvatarActivity } from './features/avatar';
*/
export { default, AvatarDock, hasWebGL } from './Avatar';
export {
  AVATAR_STATES,
  DEFAULT_LABELS,
  WORKING_STATES,
  getAudioSource,
  getAvatarActivity,
  pulseSpeech,
  setAudioSource,
  setAvatarActivity,
  useAvatarActivity,
} from './avatarStore';
export { default as useAudioLevel } from './useAudioLevel';
