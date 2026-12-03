import { useState } from 'react';
import Skeleton from '../../components/Skeleton';
import { ErrorState } from '../../components/StateMessage';
import ConnectPlatformModal from './ConnectPlatformModal';
import DisconnectPlatformModal from './DisconnectPlatformModal';
import PlatformCard from './PlatformCard';
import PlatformLoginModal from './PlatformLoginModal';
import './Armory.css';

// The platform cards plus their link / unlink dialogs. `platforms` comes from useArmoryPlatforms().
export default function PlatformGrid({ platforms }) {
  const [connecting, setConnecting] = useState(null);
  const [disconnecting, setDisconnecting] = useState(null);
  const [addingLogin, setAddingLogin] = useState(null);

  if (platforms.isLoading && !platforms.data) return <Skeleton count={4} height={196} layout="grid" minWidth={260} />;
  if (platforms.error) return <ErrorState error={platforms.error} onRetry={platforms.reload} />;

  return (
    <>
      <div className="grid stagger platform-grid" style={{ '--grid-min': '260px' }}>
        {platforms.data?.map((platform) => (
          <PlatformCard
            key={platform.id}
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
