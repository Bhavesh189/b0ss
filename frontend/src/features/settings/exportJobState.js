/*
  Pure state for Settings -> Data export/import. The export download link
  is auto-clicked, so it gets the strictest gate in the app: only the
  exact signed shape the backend mints (PUBLIC_API_URL — which carries
  the /v1 prefix, same as the API base — +
  /exports/<userId>/export-<ts>.json?exp=…&sig=…, see signedUrl and the
  export download route) may reach the click. safeUrl alone allowed any
  https URL, so a tampered response could auto-download an arbitrary
  file under the trusted b0ss-export.json name. The dev mock's
  same-origin blob: is the one other legitimate shape.

  Status is a closed set (pending/ready/failed, what requestExport and
  getExport send): a failed job used to poll the full 20 attempts and
  then claim "still being prepared", and any junk status did the same.
  An exportId only counts in the exact shape the poll route accepts
  (24 lowercase hex); a path-like id never reaches the API path.
*/

const EXPORT_ID = /^[a-f0-9]{24}$/;
const EXPORT_PATH = /^\/exports\/[a-f0-9]{24}\/export-\d+\.json$/;
const STATUSES = new Set(['pending', 'ready', 'failed']);
const MAX_URL = 2048;

function signedExportUrl(value, apiBaseUrl) {
  if (!apiBaseUrl || typeof apiBaseUrl !== 'string') return null;
  let api;
  let url;
  try {
    api = new URL(apiBaseUrl);
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.origin !== api.origin || url.username || url.password || url.hash) return null;
  // The API origin itself may be loopback http in local dev; a remote
  // API must be https, matching safeUrl's rule for followed links.
  if (url.protocol !== 'https:' && url.protocol !== api.protocol) return null;
  // The API base carries its mount prefix (/v1): the minted link is
  // <apiBase>/exports/…, so the path must start with that exact prefix.
  const prefix = api.pathname.replace(/\/+$/, '');
  const rest = url.pathname.startsWith(`${prefix}/`) ? url.pathname.slice(prefix.length) : '';
  if (!EXPORT_PATH.test(rest)) return null;
  const keys = [...url.searchParams.keys()];
  if (keys.length !== 2 || !url.searchParams.has('exp') || !url.searchParams.has('sig')) return null;
  if (!/^\d{1,20}$/.test(url.searchParams.get('exp'))) return null;
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(url.searchParams.get('sig'))) return null;
  return url.href;
}

function mockBlobUrl(value, pageUrl) {
  if (!pageUrl || typeof pageUrl !== 'string') return null;
  try {
    const page = new URL(pageUrl);
    const url = new URL(value);
    if (url.protocol !== 'blob:') return null;
    // blob:<origin>/<id> — only our own page's blobs (the dev mock).
    return url.pathname.startsWith(`${page.origin}/`) ? url.href : null;
  } catch {
    return null;
  }
}

export function coerceExportJob(raw, { apiBaseUrl = '', pageUrl = '' } = {}) {
  const job = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const exportId = typeof job.exportId === 'string' && EXPORT_ID.test(job.exportId) ? job.exportId : null;
  const status = STATUSES.has(job.status) ? job.status : 'unknown';
  let downloadUrl = null;
  if (status === 'ready' && typeof job.downloadUrl === 'string' && job.downloadUrl.length <= MAX_URL) {
    downloadUrl = signedExportUrl(job.downloadUrl, apiBaseUrl) ?? mockBlobUrl(job.downloadUrl, pageUrl);
  }
  return { exportId, status, downloadUrl, canPoll: status === 'pending' && Boolean(exportId) };
}

// Backend import rule (routes/data.js): one file, 5 MB, memory text.
// Checking here turns a silent upload failure into an instant message.
export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
const IMPORT_EXT = /\.(json|md|txt)$/i;

export function importFileProblem(file) {
  if (!file || typeof file.name !== 'string' || !IMPORT_EXT.test(file.name.trim())) return 'type';
  if (typeof file.size !== 'number' || !Number.isFinite(file.size) || file.size <= 0) return 'empty';
  if (file.size > MAX_IMPORT_BYTES) return 'tooLarge';
  return null;
}
