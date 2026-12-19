export const MIN_PASSWORD = 10;

// Use the email input's native type check. Existing users may have passwords
// created before the current length requirement, so apply it only to new ones.
export function accountErrors(form, { signup, emailMismatch, requireName = signup }) {
  const errors = {};
  if (requireName && !form.name.trim()) errors.name = 'settings.nameRequired';
  if (!form.email.trim() || emailMismatch) errors.email = 'settings.emailInvalid';
  if (!form.password) errors.password = 'auth.enterPassword';
  else if (signup && form.password.length < MIN_PASSWORD) errors.password = 'auth.passwordRule';
  return errors;
}

export function changeErrors(form, needsCurrent) {
  const errors = {};
  if (needsCurrent && !form.currentPassword) errors.currentPassword = 'auth.enterPassword';
  if (form.newPassword.length < MIN_PASSWORD) errors.newPassword = 'auth.passwordRule';
  if (form.newPassword !== form.confirm) errors.confirm = 'settings.passwordMismatch';
  return errors;
}
