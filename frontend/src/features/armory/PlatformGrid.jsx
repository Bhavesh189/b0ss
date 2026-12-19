import { useState } from 'react';
import Skeleton from '../../components/Skeleton';
import { ErrorState } from '../../components/StateMessage';
import ConnectPlatformModal from './ConnectPlatformModal';
import DisconnectPlatformModal from './DisconnectPlatformModal';
import PlatformCard from './PlatformCard';
import PlatformLoginModal from './PlatformLoginModal';
import { platformRows } from './armoryRows';
import './Armory.css';

// The platform rows plus their link / unlink dialogs. `platforms` comes from useArmoryPlatforms().
export default function PlatformGrid({ platforms }) {
  const [connecting, setConnecting] = useState(null);
  const [disconnecting, setDisconnecting] = useState(null);
  const [addingLogin, setAddingLogin] = useState(null);

  if (platforms.isLoading && !platforms.data) return <Skeleton count={3} height={120} layout="list" />;
  if (platforms.error) return <ErrorState error={platforms.error} onRetry={platforms.reload} />;

  return (
    <>
      <div className="platform-list stagger">
        {platformRows(platforms.data).map((platform) => (
          <PlatformCard
            key={platform.key}
            platform={platform}
            onConnect={setConnecting}
            onDisconnect={setDisconnecting}
            onUpdated={platforms.replace}
            onAddLogin={setAddingLogin}
            onLoginRemoved={platforms.reload}
          />
        ))}
      </div>
      <ConnectPlatformModal platform={connecting} onClose={() => setConnecting(null)} onConnected={platforms.replace} />
      <PlatformLoginModal platform={addingLogin} onClose={() => setAddingLogin(null)} onSaved={platforms.reload} />
      <DisconnectPlatformModal platform={disconnecting} onClose={() => setDisconnecting(null)} onDisconnected={platforms.markUnlinked} />
    </>
  );
}
