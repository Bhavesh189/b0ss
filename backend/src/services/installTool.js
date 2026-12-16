/**
 * Self-install tools — the agent fetches a tool it lacks at runtime.
 *
 * The download + verification happen on the HOST side (the api container
 * has network). The installed file then runs ONLY inside the sandbox, under
 * the existing scope gate: its target args still pass assertSandboxScope
 * (see runSandboxed), and the sandbox only ever executes a path that this
 * module verified and recorded in the per-user manifest — never a blanket
 * shell, never an arbitrary binary.
 *
 * Rules:
 *  - URL host allow-list only (npm / PyPI / Go proxy / GitHub release
 *    hosts). Anything else is refused before any fetch.
 *  - Size cap 50 MB (Content-Length checked first, bytes counted after).
 *  - Checksum verified when one is published/supplied: a supplied
 *    `checksum`, or registry metadata integrity (npm sha512 / PyPI sha256).
 *    A published checksum that does not match refuses the install.
 *  - Installed tools live in the user's own workspace, tools/<name>, and
 *    are recorded in tools/.installed.json (sha256, size, last-used).
 *    runInstalledTool re-hashes before every run: a tampered file refuses.
 *  - Disk/RAM pressure: LRU eviction of installed tools (oldest-unused
 *    first) when the tools dir would pass its cap or free disk is low.
 *    Eviction is reported with a lighter alternative.
 *
 * No real hunts here: downloads are host-side fetches of tool artifacts,
 * and tests stub the fetch layer / use a tiny local HTTP server.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { getStore } from '../storage/userData.js';
import { workspaceRoot } from '../storage/workspace.js';
import { runSandboxed } from './sandbox.js';

export const MAX_INSTALL_BYTES = 50 * 1024 * 1024;
export const DEFAULT_MAX_TOOLS_BYTES = 100 * 1024 * 1024;
export const MIN_FREE_DISK_BYTES = 200 * 1024 * 1024;
export const TOOLS_DIR = 'tools';
export const MANIFEST_NAME = '.installed.json';
export const LIGHTER_ALTERNATIVE =
  'Lighter alternative: use the built-in http_probe / http_fetch tools, or a smaller single-purpose tool, instead of this download.';

/** Hosts a tool download may come from — nothing else, ever. */
export const INSTALL_ALLOWED_HOSTS = Object.freeze([
  'registry.npmjs.org',
  'pypi.org',
  'files.pythonhosted.org',
  'proxy.golang.org',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'codeload.github.com',
]);

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha512Hex(buf) {
  return crypto.createHash('sha512').update(buf).digest('hex');
}

/** Tool names are single safe file names: no slashes, no traversal, no shell. */
export function validateToolName(raw) {
  const name = String(raw ?? '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
    return { ok: false, error: `Refused tool name: ${String(raw ?? '').slice(0, 80)} (letters, digits, . _ - only, no path)` };
  }
  if (name === MANIFEST_NAME) return { ok: false, error: 'Refused tool name: reserved name' };
  return { ok: true, name };
}

export function isAllowedInstallHost(host, extraAllowedHosts = []) {
  const h = String(host ?? '').toLowerCase();
  return INSTALL_ALLOWED_HOSTS.includes(h) || extraAllowedHosts.map((x) => String(x).toLowerCase()).includes(h);
}

/** Name for an install, from an explicit name or the URL's last segment. */
export function toolNameFromUrl(url, explicitName) {
  if (explicitName) return validateToolName(explicitName);
  let base = '';
  try {
    base = path.posix.basename(new URL(url).pathname);
  } catch {
    base = '';
  }
  base = base.replace(/\.(tar\.gz|tgz|zip)$/i, '');
  return validateToolName(base);
}

function parseChecksum(raw) {
  if (!raw) return null;
  const s = String(raw).trim().toLowerCase();
  const m = s.match(/^(?:sha256:|sha512:)?([0-9a-f]{64}|[0-9a-f]{128})$/);
  if (!m) return { error: 'checksum must be a sha256 (64 hex) or sha512 (128 hex) value, optionally prefixed sha256:/sha512:' };
  return { algo: m[1].length === 64 ? 'sha256' : 'sha512', hex: m[1] };
}

async function fetchBytes(url, fetchFn, { timeoutMs = 120_000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, { signal: ctrl.signal, headers: { 'User-Agent': 'B0SS-Hunter/1.0 (tool install)' } });
    if (!res.ok) throw new Error(`Download failed: HTTP ${res.status} for ${url}`);
    const len = Number(res.headers?.get?.('content-length'));
    if (Number.isFinite(len) && len > MAX_INSTALL_BYTES) {
      throw Object.assign(new Error(`Refused: download is ${Math.round(len / 1024 / 1024)} MB, over the ${MAX_INSTALL_BYTES / 1024 / 1024} MB install cap`), { code: 'INSTALL_OVERSIZE' });
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_INSTALL_BYTES) {
      throw Object.assign(new Error(`Refused: download is ${Math.round(buf.length / 1024 / 1024)} MB, over the ${MAX_INSTALL_BYTES / 1024 / 1024} MB install cap`), { code: 'INSTALL_OVERSIZE' });
    }
    return { bytes: buf, contentType: res.headers?.get?.('content-type') ?? '' };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url, fetchFn) {
  const res = await fetchFn(url, { headers: { Accept: 'application/json', 'User-Agent': 'B0SS-Hunter/1.0 (tool install)' } });
  if (!res.ok) throw new Error(`Registry lookup failed: HTTP ${res.status} for ${url}`);
  return res.json();
}

/**
 * Resolves a `package` spec to a download URL + published checksum.
 * Supported: `npm:<name>@<version|latest>`, `pypi:<name>==<version>`.
 * Go modules: pass the full proxy.golang.org zip URL as `url` instead.
 */
export async function resolvePackage(pkg, fetchFn) {
  const spec = String(pkg ?? '').trim();
  const npm = spec.match(/^npm:([@a-z0-9][@a-z0-9._/-]*)(?:@(.+))?$/i);
  if (npm) {
    const [, name, version = 'latest'] = npm;
    const meta = await fetchJson(`https://registry.npmjs.org/${encodeURIComponent(name).replace(/%2F/g, '/')}/${encodeURIComponent(version)}`, fetchFn);
    const tarball = meta?.dist?.tarball;
    if (!tarball) throw new Error(`No tarball published for npm package ${name}@${version}`);
    const integrity = String(meta.dist.integrity ?? '');
    const m = integrity.match(/^sha512-([A-Za-z0-9+/=]+)$/);
    return { url: tarball, checksum: m ? `sha512:${Buffer.from(m[1], 'base64').toString('hex')}` : null, source: `npm:${name}@${meta.version ?? version}` };
  }
  const pypi = spec.match(/^pypi:([A-Za-z0-9][A-Za-z0-9._-]*)(?:==(.+))?$/i);
  if (pypi) {
    const [, name, version = ''] = pypi;
    const meta = await fetchJson(`https://pypi.org/pypi/${encodeURIComponent(name)}${version ? `/${encodeURIComponent(version)}` : ''}/json`, fetchFn);
    const files = meta?.urls ?? [];
    const file = files.find((f) => /\.tar\.gz$/.test(f.filename ?? '')) ?? files[0];
    if (!file?.url) throw new Error(`No downloadable file published for PyPI package ${name}`);
    return { url: file.url, checksum: file.digests?.sha256 ? `sha256:${file.digests.sha256}` : null, source: `pypi:${name}==${meta.info?.version ?? version}` };
  }
  throw new Error('package must look like npm:<name>@<version> or pypi:<name>==<version> (Go modules: pass the full proxy.golang.org URL as url)');
}

// ---------------------------------------------------------------------------
// Manifest (per-user tools dir)
// ---------------------------------------------------------------------------

function toolsDir(userId) {
  return path.join(workspaceRoot(userId), TOOLS_DIR);
}

function manifestPath(userId) {
  return path.join(toolsDir(userId), MANIFEST_NAME);
}

export async function readToolManifest(userId) {
  // Guarded (Cycle 17): corrupt metadata quarantines + throws instead
  // of reading as {} and being overwritten empty on the next write.
  return getStore().readJsonGuarded(manifestPath(userId), {}, {
    validate: (doc) => Boolean(doc) && typeof doc === 'object' && !Array.isArray(doc),
  });
}

/** Locked manifest read-modify-write: parallel installs/runs/evictions
 * cannot lose each other's entries. */
async function updateToolManifest(userId, mutator) {
  return getStore().withLock(manifestPath(userId), async () => {
    const manifest = await readToolManifest(userId);
    const result = await mutator(manifest);
    await writeToolManifest(userId, manifest);
    return result;
  });
}

async function writeToolManifest(userId, manifest) {
  await getStore().ensureDir(toolsDir(userId));
  await getStore().writeBuffer(manifestPath(userId), Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
}

async function toolsDirSize(userId) {
  let total = 0;
  const entries = await fsp.readdir(toolsDir(userId), { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (!e.isFile() || e.name === MANIFEST_NAME) continue;
    total += (await fsp.stat(path.join(toolsDir(userId), e.name)).catch(() => null))?.size ?? 0;
  }
  return total;
}

async function freeDiskBytes(dir) {
  try {
    const st = await fsp.statfs(dir);
    return Number(st.bfree) * Number(st.bsize);
  } catch {
    return null; // statfs unavailable: skip the free-disk check
  }
}

/**
 * LRU eviction: deletes oldest-unused installed tools until the tools dir
 * (plus the incoming file) fits under maxToolsBytes and free disk is back
 * above the floor. Returns the evicted names.
 */
export async function maybeEvictTools(userId, opts = {}) {
  return getStore().withLock(manifestPath(userId), () => maybeEvictToolsLocked(userId, opts));
}

async function maybeEvictToolsLocked(userId, { neededBytes = 0, maxToolsBytes = DEFAULT_MAX_TOOLS_BYTES, minFreeBytes = MIN_FREE_DISK_BYTES } = {}) {
  const manifest = await readToolManifest(userId);
  const entries = Object.values(manifest).sort((a, b) => new Date(a.lastUsedAt ?? a.installedAt ?? 0) - new Date(b.lastUsedAt ?? b.installedAt ?? 0));
  const evicted = [];
  const overCap = async () => (await toolsDirSize(userId)) + neededBytes > maxToolsBytes;
  const lowDisk = async () => {
    const free = await freeDiskBytes(toolsDir(userId));
    return free !== null && free < minFreeBytes;
  };
  while (entries.length && (await overCap())) {
    const victim = entries.shift();
    await fsp.rm(path.join(toolsDir(userId), victim.name), { force: true }).catch(() => {});
    delete manifest[victim.name];
    evicted.push(victim.name);
  }
  while (entries.length && (await lowDisk())) {
    const victim = entries.shift();
    await fsp.rm(path.join(toolsDir(userId), victim.name), { force: true }).catch(() => {});
    delete manifest[victim.name];
    evicted.push(victim.name);
  }
  if (evicted.length) await writeToolManifest(userId, manifest);
  return evicted;
}

// ---------------------------------------------------------------------------
// Install + run
// ---------------------------------------------------------------------------

/**
 * Installs a tool. `fetchFn` defaults to global fetch (host-side network);
 * tests pass a stub or a fetch pointed at a local server, plus
 * `extraAllowedHosts: ['127.0.0.1']` for that server.
 */
export async function installTool(userId, { url, package: pkg, name, checksum, purpose, fetchFn = globalThis.fetch, extraAllowedHosts = [], maxToolsBytes, minFreeBytes } = {}) {
  if (!url && !pkg) return { ok: false, error: 'Give a download url or a package (npm:<name>@<version> / pypi:<name>==<version>)' };
  let downloadUrl = url;
  let publishedChecksum = null;
  let source = url;
  try {
    if (pkg) {
      const resolved = await resolvePackage(pkg, fetchFn);
      downloadUrl = resolved.url;
      publishedChecksum = resolved.checksum;
      source = resolved.source;
    }
    const host = new URL(downloadUrl).hostname.toLowerCase();
    if (!isAllowedInstallHost(host, extraAllowedHosts)) {
      return { ok: false, error: `Refused: downloads are only allowed from registry.npmjs.org, pypi.org, files.pythonhosted.org, proxy.golang.org and GitHub release hosts — not ${host}` };
    }
    const want = checksum ? parseChecksum(checksum) : null;
    if (want?.error) return { ok: false, error: want.error };
    const expect = want ?? (publishedChecksum ? parseChecksum(publishedChecksum) : null);
    if (expect?.error) return { ok: false, error: `Published checksum is not usable: ${expect.error}` };
    const named = toolNameFromUrl(downloadUrl, name);
    if (!named.ok) return { ok: false, error: named.error };
    const toolName = named.name;
    const { bytes, contentType } = await fetchBytes(downloadUrl, fetchFn);
    // Checksum first: a tampered archive is refused for tampering, not for
    // being an archive. (Archives themselves are refused below — they are
    // not unpacked yet — so npm/pypi tarballs verify but do not install.)
    if (expect) {
      const actual = expect.algo === 'sha256' ? sha256Hex(bytes) : sha512Hex(bytes);
      if (actual !== expect.hex) {
        return { ok: false, error: `Refused: ${expect.algo} checksum mismatch for ${toolName} (published ${expect.hex.slice(0, 16)}…, got ${actual.slice(0, 16)}…) — the download may be tampered with` };
      }
    }
    if (/\.(tar\.gz|tgz|zip)$/i.test(downloadUrl) || /^(application\/(x-tar|zip|gzip|x-gzip))/.test(contentType)) {
      return { ok: false, error: 'Refused: archives are not unpacked yet — link the raw binary (or a .sh/.py script) instead. ' + LIGHTER_ALTERNATIVE };
    }
    const evicted = await maybeEvictTools(userId, { neededBytes: bytes.length, maxToolsBytes, minFreeBytes });
    const full = path.join(toolsDir(userId), toolName);
    await getStore().ensureDir(toolsDir(userId));
    await getStore().writeBuffer(full, bytes);
    await fsp.chmod(full, 0o755).catch(() => {});
    const manifest = await updateToolManifest(userId, (manifest) => {
      const now = new Date().toISOString();
      manifest[toolName] = {
        name: toolName,
        url: downloadUrl,
        source,
        purpose: purpose ? String(purpose).slice(0, 500) : null,
        sha256: sha256Hex(bytes),
        size: bytes.length,
        installedAt: manifest[toolName]?.installedAt ?? now,
        lastUsedAt: now,
      };
      return manifest;
    });
    return {
      ok: true,
      name: toolName,
      path: `${TOOLS_DIR}/${toolName}`,
      url: downloadUrl,
      source,
      size: bytes.length,
      sha256: manifest[toolName].sha256,
      verified: Boolean(expect),
      ...(evicted.length && { evicted, lighterAlternative: LIGHTER_ALTERNATIVE, note: `Freed space by removing least-recently-used installed tool(s): ${evicted.join(', ')}. ${LIGHTER_ALTERNATIVE}` }),
    };
  } catch (err) {
    if (err?.code === 'INSTALL_OVERSIZE') return { ok: false, error: err.message };
    return { ok: false, error: String(err?.message ?? err).slice(0, 500) };
  }
}

export async function listInstalledTools(userId) {
  const manifest = await readToolManifest(userId);
  return Object.values(manifest).map((m) => ({ name: m.name, path: `${TOOLS_DIR}/${m.name}`, source: m.source, size: m.size, sha256: m.sha256, installedAt: m.installedAt, lastUsedAt: m.lastUsedAt, purpose: m.purpose ?? null }));
}

/**
 * Runs a verified-installed tool inside the sandbox. Re-hashes the file
 * first (a tampered file never runs); target args are scope-gated by
 * runSandboxed exactly as for built-in tools.
 */
export async function runInstalledTool(userId, { name, args = [], chatId = null, execFn } = {}) {
  const named = validateToolName(name);
  if (!named.ok) return { ok: false, error: named.error };
  const manifest = await readToolManifest(userId);
  const entry = manifest[named.name];
  if (!entry) return { ok: false, error: `No installed tool named ${named.name}. Install it first with install_tool.` };
  const full = path.join(toolsDir(userId), named.name);
  const bytes = await fsp.readFile(full).catch(() => null);
  if (!bytes) return { ok: false, error: `Installed tool ${named.name} is missing from the workspace` };
  if (sha256Hex(bytes) !== entry.sha256) {
    return { ok: false, error: `Refused: installed tool ${named.name} changed since install (checksum mismatch) — reinstall it with install_tool` };
  }
  await updateToolManifest(userId, (manifest2) => {
    if (manifest2[named.name]) manifest2[named.name].lastUsedAt = new Date().toISOString();
  }).catch(() => {});
  const toolPath = `/workspace/${TOOLS_DIR}/${named.name}`;
  return runSandboxed({ userId, chatId, command: toolPath, args, workspaceDir: workspaceRoot(userId), installedToolPath: toolPath, ...(execFn && { execFn }) });
}
