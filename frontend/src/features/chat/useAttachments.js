import { useCallback, useEffect, useRef, useState } from 'react';
import { LIMITS } from '../../config/app';
import { useToast } from '../../context/ToastContext';
import { t } from '../../i18n';
import { api } from '../../services';
import { formatBytes } from '../../utils/format';
import { isAbortError } from '../../utils/errors';

/*
  Files picked in the composer. Each one uploads straight away through the
  library service, so sending a message only has to pass file ids.
  item: { key, name, size, progress, file?: uploaded file, error? }
*/
export function useAttachments() {
  const toast = useToast();
  const [items, setItems] = useState([]);
  const controllers = useRef(new Map());

  const update = (key, changes) => setItems((current) => current.map((item) => (item.key === key ? { ...item, ...changes } : item)));

  const add = useCallback(
    (fileList) => {
      const files = Array.from(fileList ?? []);
      const room = LIMITS.attachmentsPerMessage - items.length;
      if (files.length > room) toast.error(t('chat.tooManyFiles', { max: LIMITS.attachmentsPerMessage }));

      files.slice(0, Math.max(room, 0)).forEach((file) => {
        if (file.size > LIMITS.attachmentMaxBytes) {
          toast.error(t('chat.fileTooBig', { name: file.name, max: formatBytes(LIMITS.attachmentMaxBytes) }));
          return;
        }
        const key = `${file.name}-${file.size}-${Math.random().toString(36).slice(2, 7)}`;
        const controller = new AbortController();
        controllers.current.set(key, controller);
        setItems((current) => [...current, { key, name: file.name, size: file.size, progress: 0 }]);

        api.library
          .upload(file, { onProgress: (progress) => update(key, { progress }), signal: controller.signal })
          .then((uploaded) => update(key, { file: uploaded, progress: 1 }))
          .catch((error) => {
            if (isAbortError(error)) return;
            update(key, { error });
            toast.error(t('chat.uploadFailed', { name: file.name }));
          })
          .finally(() => controllers.current.delete(key));
      });
    },
    [items.length, toast],
  );

  const remove = useCallback((key) => {
    controllers.current.get(key)?.abort();
    setItems((current) => current.filter((item) => item.key !== key));
  }, []);

  const clear = useCallback(() => setItems([]), []);

  // Cancel uploads still running when the composer goes away
  useEffect(() => {
    const running = controllers.current;
    return () => running.forEach((controller) => controller.abort());
  }, []);

  return {
    items,
    add,
    remove,
    clear,
    isUploading: items.some((item) => !item.file && !item.error),
    uploaded: items.filter((item) => item.file).map((item) => item.file),
  };
}
