import { useCallback } from 'react';
import { useAsync } from '../../hooks/useAsync';
import { api } from '../../services';

/*
  Loads the platform list and keeps it fresh after connect / test / unlink.
  Shared by the /armory page and the Armory section in Settings.
*/
export function useArmoryPlatforms() {
  const platforms = useAsync(() => api.armory.listPlatforms(), []);
  const { setData } = platforms;

  const replace = useCallback(
    (updated) => setData((current) => current?.map((item) => (item.id === updated.id ? updated : item)) ?? current),
    [setData],
  );

  const markUnlinked = useCallback(
    (platformId) =>
      setData((current) =>
        current?.map((item) =>
          item.id === platformId
            ? { ...item, status: 'disconnected', account: null, maskedKey: null, connectedAt: null, lastSyncedAt: null, counts: null }
            : item,
        ),
      ),
    [setData],
  );

  const linked = platforms.data?.filter((item) => item.status !== 'disconnected' && item.availability === 'available') ?? [];
  return { ...platforms, replace, markUnlinked, linked };
}
