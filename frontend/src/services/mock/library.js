import { clone, delay, mockId, paginate } from './utils';
import { db, sortByNewest } from './db';

const UPLOAD_STEPS = 8;

const kindByMime = [
  [/pdf/, 'pdf'],
  [/word|document/, 'doc'],
  [/sheet|excel|csv/, 'sheet'],
  [/presentation|powerpoint/, 'slides'],
  [/^video\//, 'video'],
  [/^image\//, 'image'],
  [/^audio\//, 'audio'],
];

function kindOf(mimeType = '') {
  return kindByMime.find(([pattern]) => pattern.test(mimeType))?.[1] ?? 'other';
}

export const mockLibraryApi = {
  async list({ query = '', ...options } = {}) {
    await delay();
    const needle = query.trim().toLowerCase();
    const matches = sortByNewest(db.files).filter((file) => file.name.toLowerCase().includes(needle));
    return clone(paginate(matches, options));
  },

  // Fakes upload progress; the file stays usable in this tab via an object URL
  async upload(file, { onProgress, signal } = {}) {
    for (let step = 1; step <= UPLOAD_STEPS; step += 1) {
      await delay(90, signal);
      onProgress?.(step / UPLOAD_STEPS);
    }
    const entry = {
      id: mockId('file'),
      name: file.name,
      kind: kindOf(file.type),
      mimeType: file.type || 'application/octet-stream',
      size: file.size,
      url: URL.createObjectURL(file),
      updatedAt: new Date().toISOString(),
    };
    db.files.unshift(entry);
    return clone(entry);
  },

  async getDownloadUrl(fileId) {
    const file = db.files.find((item) => item.id === fileId);
    return { url: file?.url ?? null, expiresAt: null };
  },
  // Local dev has no server workspace: an empty root
  async listWorkspace() {
    await delay();
    return { path: '', breadcrumbs: [{ name: 'workspace', path: '' }], items: [], total: 0, nextCursor: null };
  },
  async getWorkspaceDownloadUrl() {
    return { url: null, expiresAt: null };
  },
  async previewWorkspace() {
    return { text: '', truncated: false };
  },
  async getWorkspaceContent() {
    await delay();
    return new Blob([''], { type: 'text/plain' });
  },
  async remove(fileId) {
    await delay(150);
    db.files = db.files.filter((file) => file.id !== fileId);
  },
  // Cycle 21/26: no report store in local dev — canonical English only.
  async reportLanguage() {
    return { activeLanguage: 'en', activeName: 'English', dir: 'ltr', stale: false, translations: [], availableLanguages: [] };
  },
  async setReportLanguage() {
    return { activeLanguage: 'en', activeName: 'English', dir: 'ltr', stale: false, translations: [], availableLanguages: [] };
  },
};
