export const PHOTO_LIMIT = 5 * 1024 * 1024;

export function photoErrorKey(file) {
  if (file.size > PHOTO_LIMIT) return 'settings.photoTooLarge';
  // Some mobile pickers do not provide a MIME type. Let the API check those files.
  if (!file.size || (file.type && !file.type.startsWith('image/'))) return 'settings.invalidPhoto';
  return '';
}

export function profileFields(user) {
  return { name: user?.name ?? '', email: user?.email ?? '', currentPassword: '' };
}

export function profileChanges(user, form) {
  const changes = {};
  const name = form.name.trim();
  const email = form.email.trim().toLowerCase();
  if (name !== (user?.name ?? '')) changes.name = name;
  if (user?.hasPassword !== false && email !== (user?.email ?? '').toLowerCase()) {
    changes.email = email;
    changes.currentPassword = form.currentPassword;
  }
  return changes;
}
