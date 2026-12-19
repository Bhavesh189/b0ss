/*
  Pure gate for the Help & Support receipt reference. HelpSection used
  to render the answer's id raw inside <code>, so a junk answer — an
  object id from a torn/imported row, an array, a huge string — either
  crashed all of Settings ("Objects are not valid as a React child")
  right after a successful send, or blew up the receipt layout.

  Only the exact shapes that are really minted may show: the backend
  support routes answer { id: String(doc._id) }, a 24-char lowercase
  hex ObjectId; the dev mock answers fb_/iss_ + 8 base36 chars.
  Anything else yields '' and the receipt simply shows no reference,
  same as a missing id always did.
*/

const BACKEND_ID = /^[a-f0-9]{24}$/;
const MOCK_ID = /^(fb|iss)_[a-z0-9]{8}$/;

export function supportReceiptReference(raw) {
  const id = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw.id : null;
  if (typeof id !== 'string') return '';
  return BACKEND_ID.test(id) || MOCK_ID.test(id) ? id : '';
}
