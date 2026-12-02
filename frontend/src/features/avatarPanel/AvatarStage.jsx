/*
  AvatarStage
  ---------------------------------------------------------------------------
  The framed "stand" the avatar lives on: a card in the page's own surface
  colour (light on light themes, dark on dark), a hairline border, a soft
  floor shadow and a faint grid, so the figure reads as an object placed on
  the page rather than a video playing in a black box.

  Used by the desktop side panel, the phone bottom sheet, the call screen
  and Settings -> Voice & Avatar.
*/
import Avatar from '../avatar';
import './AvatarStage.css';

export default function AvatarStage({ size = 240, className = '', compact = false, ...avatarProps }) {
  return (
    <div className={`avatar-stage ${compact ? 'avatar-stage--compact' : ''} ${className}`.trim()}>
      <div className="avatar-stage__floor" aria-hidden="true" />
      <Avatar size={size} {...avatarProps} />
    </div>
  );
}
