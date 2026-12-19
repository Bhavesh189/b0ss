import { useCallback } from 'react';
import { useAsync } from '../../hooks/useAsync';
import { api } from '../../services';
import { linkedPlatforms, markPlatformUnlinked, replacePlatform } from './armoryRows';

/*
  Loads the platform list and keeps it fresh after connect / test / unlink.
  Shared by the /armory page and the Armory section in Settings.
*/
export function useArmoryPlatforms() {
  const platforms = useAsync(() => api.armory.listPlatforms(), []);
  const { setData } = platforms;

  // Folds and the linked list go through armoryRows: the cached
  // payload is never trusted to be an array of well-formed rows.
  const replace = useCallback((updated) => setData((current) => replacePlatform(current, updated)), [setData]);

  const markUnlinked = useCallback(
    (platformId) => setData((current) => markPlatformUnlinked(current, platformId)),
    [setData],
  );

  const linked = linkedPlatforms(platforms.data);
  return { ...platforms, replace, markUnlinked, linked };
}
