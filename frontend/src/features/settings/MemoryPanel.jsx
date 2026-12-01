import { useState } from 'react';
import Button from '../../components/Button';
import IconButton from '../../components/IconButton';
import Skeleton from '../../components/Skeleton';
import { useAsync } from '../../hooks/useAsync';
import { t } from '../../i18n';
import { api } from '../../services';
import { formatShortDate } from '../../utils/date';
import { SettingsGroup, SettingsNote } from './SettingsBlocks';
import { useSettingsAction } from './useSettingsAction';

// What B0SS remembers about you (GET /memories). Edit or delete any entry.
export default function MemoryPanel() {
  const run = useSettingsAction();
  const memories = useAsync(() => api.memories.list({ limit: 50 }), []);
  const [editing, setEditing] = useState(null); // { id, content }
  const items = memories.data?.items ?? [];

  const save = async () => {
    const ok = await run(() => api.memories.update(editing.id, { content: editing.content.trim() }), t('memory.saved'));
    if (!ok) return;
    memories.setData((data) => ({ ...data, items: data.items.map((item) => (item.id === editing.id ? { ...item, content: editing.content.trim() } : item)) }));
    setEditing(null);
  };

  const remove = async (memory) => {
    if (await run(() => api.memories.remove(memory.id), t('memory.deleted'))) {
      memories.setData((data) => ({ ...data, items: data.items.filter((item) => item.id !== memory.id) }));
    }
  };

  return (
    <SettingsGroup title={t('memory.title')} description={t('memory.hint')}>
      {memories.isLoading ? (
        <Skeleton count={3} height={44} />
      ) : items.length === 0 ? (
        <SettingsNote>{t('memory.empty')}</SettingsNote>
      ) : (
        <ul className="memory-list">
          {items.map((memory) => (
            <li key={memory.id} className="memory-list__item">
              {editing?.id === memory.id ? (
                <div className="memory-list__edit">
                  <textarea className="input input--multiline" rows={3} value={editing.content} onChange={(event) => setEditing({ ...editing, content: event.target.value })} aria-label={t('memory.edit')} />
                  <div className="settings-actions">
                    <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                      {t('common.cancel')}
                    </Button>
                    <Button size="sm" variant="primary" onClick={save} disabled={!editing.content.trim()}>
                      {t('common.save')}
                    </Button>
                  </div>
                </div>
              ) : (
                <>
                  <span className="memory-list__text">
                    <span>{memory.content}</span>
                    <span className="memory-list__meta">{formatShortDate(memory.updatedAt ?? memory.createdAt)}</span>
                  </span>
                  <IconButton icon="edit" size={15} label={t('memory.edit')} onClick={() => setEditing({ id: memory.id, content: memory.content })} />
                  <IconButton icon="trash" size={15} label={t('memory.delete')} onClick={() => remove(memory)} />
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </SettingsGroup>
  );
}
