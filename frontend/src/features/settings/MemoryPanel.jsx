import { useState } from 'react';
import Button from '../../components/Button';
import IconButton from '../../components/IconButton';
import Skeleton from '../../components/Skeleton';
import { ErrorState } from '../../components/StateMessage';
import { useAsync } from '../../hooks/useAsync';
import { t } from '../../i18n';
import { api } from '../../services';
import { formatShortDate } from '../../utils/date';
import { SettingsGroup, SettingsNote } from './SettingsBlocks';
import { useSettingsAction } from './useSettingsAction';
import { memoryRows, withMemoryContent, withoutMemory } from './memoryRows';

// What B0SS remembers about you (GET /memories). Edit or delete any entry.
export default function MemoryPanel() {
  const run = useSettingsAction();
  const memories = useAsync(() => api.memories.list({ limit: 50 }), []);
  const [editing, setEditing] = useState(null); // { id, content }
  const [busyId, setBusyId] = useState(null);
  // Rows are coerced before render (memoryRows): a junk payload row can
  // never crash the panel or reach React as a child. A row without a
  // usable id stays listed with its actions off.
  const items = memoryRows(memories.data);

  const save = async () => {
    const content = editing.content.trim();
    setBusyId(editing.id);
    const ok = await run(() => api.memories.update(editing.id, { content }), t('memory.saved'));
    setBusyId(null);
    if (!ok) return;
    memories.setData((data) => withMemoryContent(data, editing.id, content));
    setEditing(null);
  };

  const remove = async (memory) => {
    setBusyId(memory.id);
    const ok = await run(() => api.memories.remove(memory.id), t('memory.deleted'));
    setBusyId(null);
    if (ok) memories.setData((data) => withoutMemory(data, memory.id));
  };

  return (
    <SettingsGroup title={t('memory.title')} description={t('memory.hint')}>
      {memories.isLoading ? (
        <Skeleton count={3} height={44} />
      ) : memories.error && items.length === 0 ? (
        <ErrorState error={memories.error} onRetry={memories.reload} />
      ) : items.length === 0 ? (
        <SettingsNote>{t('memory.empty')}</SettingsNote>
      ) : (
        <ul className="memory-list">
          {items.map((memory) => (
            <li key={memory.key} className="memory-list__item">
              {editing?.id === memory.id && memory.id ? (
                <div className="memory-list__edit">
                  <textarea className="input input--multiline" rows={3} value={editing.content} onChange={(event) => setEditing({ ...editing, content: event.target.value })} aria-label={t('memory.edit')} />
                  <div className="settings-actions">
                    <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                      {t('common.cancel')}
                    </Button>
                    <Button size="sm" variant="primary" onClick={save} isLoading={busyId === memory.id} disabled={!editing.content.trim()}>
                      {t('common.save')}
                    </Button>
                  </div>
                </div>
              ) : (
                <>
                  <span className="memory-list__text">
                    <span>{memory.content}</span>
                    <span className="memory-list__meta">{formatShortDate(memory.date)}</span>
                  </span>
                  <IconButton icon="edit" size={15} label={t('memory.edit')} disabled={!memory.id || busyId === memory.id} onClick={() => setEditing({ id: memory.id, content: memory.content })} />
                  <IconButton icon="trash" size={15} label={t('memory.delete')} disabled={!memory.id || busyId === memory.id} onClick={() => remove(memory)} />
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </SettingsGroup>
  );
}
