/*
  AvatarStage
  ---------------------------------------------------------------------------
  The "stand" the avatar lives on, in the page's own surface colour (light on
  light themes, dark on dark) with a hairline border, so the figure reads as
  an object placed on the page rather than a video in a black box.

    shape="card"    rounded card with a faint grid and floor shadow
                    (call screen, Settings -> Voice & Avatar)
    shape="circle"  a round portrait, like a profile photo: the side panel
                    and the phone sheet. A thin ring turns slowly around it
                    while B0SS is working and rests when it is idle.
*/
import Avatar, { WORKING_STATES, useAvatarActivity } from '../avatar';
import './AvatarStage.css';

export default function AvatarStage({ size = 240, className = '', compact = false, shape = 'card', ...avatarProps }) {
  const { state } = useAvatarActivity();
  const isWorking = WORKING_STATES.includes(state);

  if (shape === 'circle') {
    return (
      <div className={`avatar-stage avatar-stage--circle ${isWorking ? 'avatar-stage--working' : ''} ${className}`.trim()} style={{ '--stage-size': `${size}px` }}>
        <span className="avatar-stage__ring" aria-hidden="true" />
        <div className="avatar-stage__disc">
          <Avatar size={size} {...avatarProps} />
        </div>
      </div>
    );
  }

  return (
    <div className={`avatar-stage ${compact ? 'avatar-stage--compact' : ''} ${className}`.trim()}>
      <div className="avatar-stage__floor" aria-hidden="true" />
      <Avatar size={size} {...avatarProps} />
    </div>
  );
}
