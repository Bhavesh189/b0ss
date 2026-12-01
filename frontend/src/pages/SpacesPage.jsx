import { useState } from 'react';
import AsyncContent from '../components/AsyncContent';
import Button from '../components/Button';
import { TextField } from '../components/Field';
import Icon from '../components/Icon';
import Modal from '../components/Modal';
import PageHeader from '../components/PageHeader';
import { useToast } from '../context/ToastContext';
import { useAsync } from '../hooks/useAsync';
import { t } from '../i18n';
import { api } from '../services';
import { errorMessage } from '../utils/errors';
import './SpacesPage.css';
import { safeUrl } from '../utils/url';

export default function SpacesPage() {
  const spaces = useAsync(() => api.spaces.list(), []);
  const [isCreating, setIsCreating] = useState(false);

  const newSpaceButton = (
    <Button variant="primary" icon={<Icon name="plus" size={18} />} onClick={() => setIsCreating(true)}>
      {t('spaces.new')}
    </Button>
  );

  return (
    <div className="page">
      <PageHeader title={t('spaces.title')} subtitle={t('spaces.subtitle')} action={newSpaceButton} />

      <AsyncContent
        isLoading={spaces.isLoading}
        error={spaces.error}
        onRetry={spaces.reload}
        isEmpty={spaces.data?.length === 0}
        skeleton={{ count: 3, height: 210, layout: 'grid', minWidth: 260 }}
        empty={{ icon: 'spaces', title: t('spaces.emptyTitle'), description: t('spaces.emptyBody'), action: newSpaceButton }}
      >
        <div className="grid stagger" style={{ '--grid-min': '260px' }}>
          {spaces.data?.map((space) => (
            <SpaceCard key={space.id} space={space} />
          ))}
        </div>
      </AsyncContent>

      <NewSpaceModal
        isOpen={isCreating}
        onClose={() => setIsCreating(false)}
        onCreated={(space) => spaces.setData((current) => [space, ...(current ?? [])])}
      />
    </div>
  );
}

function SpaceCard({ space }) {
  const content = (
    <>
      <div className="space-card__preview" aria-hidden="true">
        <span />
        <span />
        <span />
      </div>
      <div className="space-card__info">
        <h2>{space.name}</h2>
        <p>{space.description}</p>
      </div>
    </>
  );

  const style = space.accent ? { '--space-accent': space.accent } : undefined;

  // Spaces with a URL open the app; others are still being built
  return space.url ? (
    <a href={safeUrl(space.url) ?? undefined} target="_blank" rel="noopener noreferrer" className="card card--interactive space-card" style={style}>
      {content}
    </a>
  ) : (
    <article className="card space-card" style={style}>
      {content}
    </article>
  );
}

const EMPTY_FORM = { name: '', description: '' };

function NewSpaceModal({ isOpen, onClose, onCreated }) {
  const toast = useToast();
  const [form, setForm] = useState(EMPTY_FORM);
  const [isSaving, setIsSaving] = useState(false);
  const setField = (key) => (value) => setForm((current) => ({ ...current, [key]: value }));

  const close = () => {
    setForm(EMPTY_FORM);
    onClose();
  };

  const save = async () => {
    setIsSaving(true);
    try {
      const space = await api.spaces.create({ name: form.name.trim(), description: form.description.trim() });
      onCreated(space);
      toast.success(t('spaces.created'));
      close();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={close}
      title={t('spaces.new')}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" onClick={save} isLoading={isSaving} disabled={!form.name.trim() || !form.description.trim()}>
            {t('common.create')}
          </Button>
        </>
      }
    >
      <TextField label={t('spaces.formName')} value={form.name} onChange={setField('name')} maxLength={60} autoFocus />
      <TextField label={t('spaces.formDescription')} value={form.description} onChange={setField('description')} multiline rows={4} maxLength={500} />
    </Modal>
  );
}
