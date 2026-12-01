import { useCallback } from 'react';
import { useToast } from '../../context/ToastContext';
import { errorMessage } from '../../utils/errors';

/*
  Wraps a settings action so failures surface the same way everywhere:
  a toast with the server's message (pre-launch "not live" errors are
  shown as a neutral note by the toast helper, never as red errors).
  run(fn, successMessage) resolves to true on success.
*/
export function useSettingsAction() {
  const toast = useToast();
  return useCallback(
    async (action, successMessage) => {
      try {
        await action();
        if (successMessage) toast.success(successMessage);
        return true;
      } catch (error) {
        toast.error(errorMessage(error));
        return false;
      }
    },
    [toast],
  );
}
