/**
 * Sandboxed command execution — the hunt's own tool container.
 *
 * One heavy tool run at a time (the server has 1 GB RAM): runs serialise
 * through a single slot, each in its own throwaway Docker container with
 * hard caps (memory, memory-swap, CPU, pids), a read-only rootfs, no
 * capabilities, no new privileges, and ONLY the user's own agent workspace
 * mounted (at /workspace). Nothing else on the server — no /data, no other
 * user's files, no secrets — is visible inside the container.
 *
 * Egress: containers run with `--network none` unless the command is given
 * an in-scope target, in which case they run on the default bridge with the
 * cloud metadata addresses blackholed. Every target-like argument is
 * scope-checked (assertInScope) and SSRF-checked (assertPublicHost) BEFORE
 * the container starts, so the agent can only ever point a tool at a target
 * it is authorised to test. A filtering egress proxy is the follow-up
 * hardening; the launch-time scope gate is the enforcement in v1.
 *
 * Workspace mount: the api talks to the HOST's Docker daemon through the
 * socket, so the `-v` source is resolved on the host, not in this
 * container. When the api itself runs in a container whose data dir is a
 * bind mount (Oracle: container /data == host /opt/b0ss/data), the
 * container path does not exist on the host — Docker silently creates an
 * empty dir there and the sandbox sees an empty workspace (found by live
 * verification 2026-12-07: agent-written scripts were invisible inside
 * sandbox containers). HOST_DATA_DIR is the host-side path of DATA_DIR;
 * hostWorkspaceDir() translates the mount source, the in-container
 * /workspace path is unchanged. Empty HOST_DATA_DIR (dev, tests) means
 * the paths already coincide and nothing is translated.
 *
 * Watchdog: while a container runs, its memory is polled with
 * `docker stats`; over the cap the container is killed and the agent is
 * told to use a lighter alternative (fewer targets, smaller wordlist,
 * http_probe/http_fetch instead). `watchProcess` does the same for a local
 * child process (used by tests and by any future local driver).
 *
 * With no Docker configured (SANDBOX_DRIVER unset) everything here answers
 * with the same clean "not configured" message the old run_command gave —
 * tests and small deployments never need Docker.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from '../config/env.js';
import { assertInScope, assertPublicHost, hostOf } from './scope.js';

const execFileAsync = promisify(execFile);

// Tools the agent may run inside the sandbox. Deliberately small: each one
// is a checksum-verified official release in the tools image (see
// backend/tools/). Anything else is refused before a container starts.
// katana 1.9.0 + dalfox 3.3.0 joined in the infinity round: katana 1.9.0 ships
// katana-1.9.0-checksums.txt; dalfox 3.3.0's tarball is verified against its
// per-asset .sha256 (its checksum.txt covers only source archives).
//
// Two narrow, verified exceptions (human-like hunter round): a tool the
// agent installed through installTool.js (its path is in the per-user
// manifest, re-hashed before every run) and an agent-written script in the
// workspace scripts/ folder run by a listed interpreter. Both are passed
// in as opts by their own module — validateSandboxArgs never accepts an
// arbitrary command, and the scope gate below still applies to every
// target argument either way.
export const SANDBOX_ALLOWED_BINARIES = Object.freeze([
  'httpx',
  'subfinder',
  'nuclei',
  'ffuf',
  'katana',
  'dalfox',
  'nmap',
  'curl',
  'dig',
]);

// Interpreters that may run an agent-written workspace script. All four
// ship in the sandbox image (backend/tools/Dockerfile: sh via busybox,
// bash, python3, node).
export const SANDBOX_SCRIPT_INTERPRETERS = Object.freeze(['sh', 'bash', 'python3', 'node']);

// Exact shapes for the two verified exceptions above. A path that does
// not match is never an exception — it is refused like any other command.
const INSTALLED_TOOL_PATH = /^\/workspace\/tools\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const AGENT_SCRIPT_PATH = /^\/workspace\/scripts\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// Paths a tool argument may point at. Everything else absolute is refused:
// the container only ever sees /workspace (the user's workspace) plus the
// image's own template/wordlist dirs.
const ALLOWED_ARG_PATH_PREFIXES = ['/workspace', '/templates', '/usr/share/wordlists'];

// Shell metacharacters: arguments are passed to `docker run` as an argv, never
// through a shell, but a tool argument containing one is never legitimate
// (a URL, a host, a flag, a wordlist name) and usually an escape attempt.
const SHELL_META = /[;&|<>$`\\!\n\r]/;

export function isSandboxEnabled() {
  return config.SANDBOX_DRIVER === 'docker';
}

export function sandboxDisabledResult() {
  return { ok: false, note: 'Sandboxed command execution is not configured on this server.' };
}

/** Hard caps for one sandbox container, from env (sized for the 1 GB VM). */
export function sandboxLimits() {
  return {
    memoryMB: config.SANDBOX_MEMORY_MB,
    cpus: String(config.SANDBOX_CPUS),
    pidsLimit: config.SANDBOX_PIDS_LIMIT,
    timeoutMs: config.SANDBOX_TIMEOUT_MS,
  };
}

/** Arguments that look like a target (a URL or a bare host) and must be scope-checked. */
export function extractTargetArgs(args) {
  const targets = [];
  for (const a of args ?? []) {
    const s = String(a);
    // URLs anywhere in the argument: bare, --url=https://…, -uhttps://…
    for (const m of s.matchAll(/https?:\/\/[^\s'"]+/gi)) targets.push(m[0]);
    if (/https?:\/\//i.test(s)) continue;
    // --flag=value / flag=value host forms
    const eq = s.includes('=') ? s.split('=').slice(1).join('=') : s;
    if (eq.startsWith('-') || eq.includes(' ')) continue;
    if (/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/[^\s]*)?$/i.test(eq) && !/\.(txt|json|yaml|yml|md|sh|py|js|html|xml|csv)$/i.test(eq)) {
      targets.push(eq);
    } else if (/^\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?$/.test(eq)) {
      targets.push(eq);
    }
  }
  return [...new Set(targets)];
}

/**
 * HTTP method a sandboxed command will use, where it can be known:
 * curl -X/--request, -d/--data* (POST), -I (HEAD); ffuf/nuclei/katana
 * -X/-method; everything else GET. Deny-method rules are checked with
 * this method — a POST-only deny cannot be bypassed via run_command.
 */
export function sandboxMethod(command, args = []) {
  const list = (args ?? []).map(String);
  for (let i = 0; i < list.length; i += 1) {
    const a = list[i];
    const inline = a.match(/^(?:-X|--request|-method|--method)=([A-Za-z]+)$/);
    if (inline) return inline[1].toUpperCase();
    if (['-X', '--request', '-method', '--method'].includes(a) && list[i + 1]) {
      return String(list[i + 1]).toUpperCase();
    }
    if (/^-X[A-Za-z]+$/.test(a)) return a.slice(2).toUpperCase();
  }
  if (command === 'curl') {
    if (list.some((a) => ['-I', '--head'].includes(a))) return 'HEAD';
    if (list.some((a) => /^(-d|--data|--data-raw|--data-binary|--data-urlencode|--form|-F|--json)(=.*)?$/.test(a))) return 'POST';
    if (list.some((a) => a === '-G' || a === '--get')) return 'GET';
  }
  return 'GET';
}

/**
 * Pure validation of a sandbox call: allowlisted binary, no shell tricks,
 * no path escapes. Scope checks need the user and run separately
 * (assertSandboxScope) because they hit the database.
 *
 * opts.installedToolPath: the exact /workspace/tools/<name> of a tool
 * this module's caller verified (installTool.js manifest + re-hash).
 * opts.scriptPath: the exact /workspace/scripts/<name> of an agent-written
 * script, run by a listed interpreter (agentScripts.js). Either opt lifts
 * ONLY the command check for that one exact path — argument validation and
 * the scope gate are unchanged.
 */
export function validateSandboxArgs(command, args = [], opts = {}) {
  const installedOk = opts.installedToolPath && command === opts.installedToolPath && INSTALLED_TOOL_PATH.test(command);
  const scriptOk =
    opts.scriptPath && SANDBOX_SCRIPT_INTERPRETERS.includes(command) && args[0] === opts.scriptPath && AGENT_SCRIPT_PATH.test(opts.scriptPath);
  if (!installedOk && !scriptOk && !SANDBOX_ALLOWED_BINARIES.includes(command)) {
    return { ok: false, error: `Not a sandboxed tool: ${command}. Use one of: ${SANDBOX_ALLOWED_BINARIES.join(', ')}.` };
  }
  const list = validateSandboxArgList(args);
  if (!list.ok) return list;
  return validateScannerRate(command, args);
}

/** Noise caps per scanner binary: one run_command must not fire thousands
 * of requests at an LLM-chosen rate past the governor. Caps are code, not
 * playbook prose; over-cap values are refused with the allowed maximum. */
const rateCaps = (caps) => Object.freeze(Object.assign(Object.create(null), caps));
export const SCANNER_RATE_CAPS = rateCaps({
  ffuf: rateCaps({ '-rate': 10, '-t': 10, '-p': null }),
  nuclei: rateCaps({ '-rl': 10, '-rate-limit': 10, '-c': 10, '-concurrency': 10, '-bs': 10, '-bulk-size': 10 }),
  katana: rateCaps({ '-rl': 10, '-rate-limit': 10, '-c': 10, '-concurrency': 10, '-p': 5, '-parallelism': 5 }),
  httpx: rateCaps({ '-rl': 10, '-rate-limit': 10, '-t': 10, '-threads': 10 }),
  dalfox: rateCaps({ '--worker': 5 }),
  subfinder: rateCaps({ '-t': 10 }),
  nmap: rateCaps({ '--max-rate': 50, '--min-rate': 0 }),
});

export function validateScannerRate(command, args = []) {
  const caps = SCANNER_RATE_CAPS[command];
  if (!caps) return { ok: true };
  for (let i = 0; i < args.length; i += 1) {
    const a = String(args[i]);
    const [flag, inline] = a.includes('=') ? a.split(/=(.*)/s).slice(0, 2) : [a, null];
    if (!(flag in caps)) continue;
    const cap = caps[flag];
    if (cap == null) continue;
    const raw = inline ?? args[i + 1];
    const n = Number(raw);
    if (!Number.isFinite(n) || n > cap) {
      return { ok: false, error: `Refused ${command} ${flag} ${raw ?? ''}: noise cap is ${cap} (governor-safe rate). Use ${flag} ${cap} or lower.` };
    }
  }
  return { ok: true };
}

function validateSandboxArgList(args = []) {
  for (const a of args) {
    const s = String(a);
    if (SHELL_META.test(s)) return { ok: false, error: `Refused argument containing shell characters: ${s.slice(0, 80)}` };
    if (s.includes('..')) return { ok: false, error: `Refused argument containing "..": ${s.slice(0, 80)}` };
    if (s.startsWith('/') && !ALLOWED_ARG_PATH_PREFIXES.some((p) => s === p || s.startsWith(`${p}/`))) {
      return { ok: false, error: `Refused absolute path outside the workspace: ${s.slice(0, 80)}` };
    }
    if (s.length > 2000) return { ok: false, error: 'Refused over-long argument' };
  }
  return { ok: true };
}

/** Scope + SSRF checks for every target-like argument. Throws 403 when refused. */
export async function assertSandboxScope(userId, args, { chatId = null, command = null } = {}) {
  const method = sandboxMethod(command, args);
  for (const t of extractTargetArgs(args)) {
    await assertInScope(userId, t, { chatId, method });
    // Tests/dev may point at 127.0.0.1 mock targets (same flag as safeFetch);
    // in production internal addresses are always refused.
    if (!config.ALLOW_PRIVATE_NETWORK_TARGETS) await assertPublicHost(hostOf(t));
  }
}

// ---------------------------------------------------------------------------
// docker argv (pure: buildable and testable without Docker)
// ---------------------------------------------------------------------------

export function sandboxContainerName() {
  return `b0ss-sandbox-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

/**
 * `docker run` argv for one sandboxed call.
 * network: 'offline' (--network none) or 'scoped' (bridge, metadata blackholed).
 */
export function buildDockerArgs({ command, args = [], workspaceDir, containerName, network = 'offline', limits = sandboxLimits() }) {
  const argv = [
    'run',
    '--rm',
    '--name',
    containerName,
    '--memory',
    `${limits.memoryMB}m`,
    '--memory-swap',
    `${limits.memoryMB}m`,
    '--cpus',
    String(limits.cpus),
    '--pids-limit',
    String(limits.pidsLimit),
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--tmpfs',
    '/tmp:rw,size=64m',
    '-e',
    'HOME=/tmp',
    '-v',
    `${hostWorkspaceDir(workspaceDir)}:/workspace:rw`,
    '-w',
    '/workspace',
  ];
  if (network === 'offline') {
    argv.push('--network', 'none');
  } else {
    // Scoped egress: the container may reach the network, but only ever at
    // targets the scope guard already approved (see assertSandboxScope).
    // Cloud metadata endpoints are blackholed so a rogue binary cannot
    // reach them even if it tried.
    argv.push('--network', 'bridge');
    for (const host of ['169.254.169.254', 'metadata.google.internal', 'metadata']) {
      argv.push('--add-host', `${host}:127.0.0.1`);
    }
  }
  argv.push(config.SANDBOX_IMAGE, command, ...args.map(String));
  return argv;
}

/** Host-side path of a workspace dir, for the docker `-v` mount (see header). */
export function hostWorkspaceDir(workspaceDir, { dataDir = config.DATA_DIR, hostDataDir = config.HOST_DATA_DIR } = {}) {
  const host = String(hostDataDir ?? '').trim();
  if (!host) return workspaceDir;
  const base = path.resolve(String(dataDir ?? './data'));
  const full = path.resolve(String(workspaceDir ?? ''));
  if (full !== base && !full.startsWith(`${base}${path.sep}`)) return workspaceDir;
  return full === base ? host : path.join(host, path.relative(base, full));
}

/** Parses one `docker stats --format '{{.MemUsage}}'` value: "12.34MiB / 512MiB". */
export function parseMemUsage(line) {
  const m = String(line ?? '').match(/([\d.]+)\s*([KMG]iB)\s*\/\s*([\d.]+)\s*([KMG]iB)/i);
  if (!m) return null;
  const mult = { kib: 1 / 1024, mib: 1, gib: 1024 };
  return {
    usedMB: Number(m[1]) * (mult[m[2].toLowerCase()] ?? 1),
    limitMB: Number(m[3]) * (mult[m[4].toLowerCase()] ?? 1),
  };
}

// ---------------------------------------------------------------------------
// One heavy process at a time
// ---------------------------------------------------------------------------

let heavyQueue = Promise.resolve();
let heavyRunning = 0;

export function heavySlotStatus() {
  return { running: heavyRunning, maxConcurrent: Math.max(1, config.SANDBOX_MAX_CONCURRENT) };
}

/** Runs `fn` holding the single heavy-process slot; queued runs wait their turn. */
export function withHeavySlot(fn) {
  const run = heavyQueue.then(async () => {
    heavyRunning += 1;
    try {
      return await fn();
    } finally {
      heavyRunning -= 1;
    }
  });
  // A failure must not break the queue for the next run.
  heavyQueue = run.catch(() => {});
  return run;
}

// ---------------------------------------------------------------------------
// Watchdogs
// ---------------------------------------------------------------------------

/**
 * Watches a local child process's resident memory (Linux /proc) and kills it
 * over the limit. Resolves { killed, peakRssMB, watchdog } — watchdog is
 * 'unavailable' where /proc has no entry for the pid (non-Linux), in which
 * case the caller still has the exec timeout as its backstop.
 */
export function watchProcess(child, { maxRssMB, pollMs = 500 } = {}) {
  return new Promise((resolve) => {
    let peakRssMB = 0;
    let killed = false;
    let unavailable = false;
    const timer = setInterval(async () => {
      if (child.exitCode !== null) return;
      let status;
      try {
        status = await fs.readFile(`/proc/${child.pid}/status`, 'utf8');
      } catch {
        unavailable = true;
        clearInterval(timer);
        resolve({ killed: false, peakRssMB, watchdog: 'unavailable' });
        return;
      }
      const m = status.match(/VmRSS:\s*(\d+)\s*kB/);
      if (!m) return;
      const rssMB = Number(m[1]) / 1024;
      if (rssMB > peakRssMB) peakRssMB = rssMB;
      if (rssMB > maxRssMB) {
        killed = true;
        clearInterval(timer);
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
        resolve({ killed, peakRssMB, watchdog: 'rss' });
      }
    }, pollMs);
    child.once('exit', () => {
      clearInterval(timer);
      resolve({ killed, peakRssMB, watchdog: unavailable ? 'unavailable' : 'rss' });
    });
  });
}

async function watchContainer(name, { maxRssMB, execFn = execFileAsync, pollMs = 1000, isDone = () => false }) {
  for (;;) {
    await new Promise((r) => setTimeout(r, pollMs));
    if (isDone()) return { killed: false };
    let out;
    try {
      ({ stdout: out } = await execFn('docker', ['stats', '--no-stream', '--format', '{{.MemUsage}}', name], { timeout: 10000 }));
    } catch {
      continue; // stats hiccup (container starting/stopping): keep watching
    }
    const usage = parseMemUsage(out);
    if (usage && usage.usedMB > maxRssMB) {
      await execFn('docker', ['kill', name], { timeout: 10000 }).catch(() => {});
      return { killed: true, peakRssMB: usage.usedMB };
    }
  }
}

export const WATCHDOG_NOTE =
  'Killed: the tool passed the sandbox memory limit. Use a lighter alternative — fewer targets, a smaller wordlist, a lower rate, or http_probe / http_fetch instead of the heavy tool.';

// ---------------------------------------------------------------------------
// The run itself
// ---------------------------------------------------------------------------

/**
 * Runs one tool inside the sandbox. Returns the result the agent sees.
 * `execFn` is injectable so tests can stub Docker out.
 */
export async function runSandboxed({ userId, chatId, command, args = [], workspaceDir, network = 'auto', execFn = execFileAsync, scriptPath, installedToolPath }) {
  if (!isSandboxEnabled()) return sandboxDisabledResult();
  const valid = validateSandboxArgs(command, args, { scriptPath, installedToolPath });
  if (!valid.ok) return { ok: false, error: valid.error };
  try {
    await assertSandboxScope(userId, args, { chatId, command });
  } catch (err) {
    return { ok: false, error: String(err.message ?? err) };
  }
  const mode = network === 'auto' ? (extractTargetArgs(args).length ? 'scoped' : 'offline') : network;
  const limits = sandboxLimits();
  const name = sandboxContainerName();
  const dockerArgs = buildDockerArgs({ command, args, workspaceDir, containerName: name, network: mode, limits });

  return withHeavySlot(async () => {
    let done = false;
    const watchdog = watchContainer(name, { maxRssMB: limits.memoryMB, execFn, isDone: () => done });
    // The exec timeout alone cannot stop a hung tool: `docker run` forwards
    // SIGTERM to the container and waits, and a PID-1 tool may ignore the
    // default-disposition SIGTERM (dalfox did — a scan ran 30+ min past the
    // 10-min timeout and the turn hung). So a second timer SIGKILLs the
    // container itself; the exec then settles and the agent gets a timeout
    // error instead of a dead turn.
    let timeoutId;
    const timeoutP = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        execFn('docker', ['kill', name], { timeout: 10000 }).catch(() => {});
        reject(Object.assign(new Error(`Sandbox timed out after ${Math.round(limits.timeoutMs / 60000)} min — use a narrower target, fewer templates, or a lighter tool`), { code: 'SANDBOX_TIMEOUT' }));
      }, limits.timeoutMs);
    });
    const execP = execFn('docker', dockerArgs, { timeout: limits.timeoutMs, maxBuffer: 4 * 1024 * 1024 });
    execP.catch(() => {}); // the race may already have settled via the timeout
    try {
      const { stdout, stderr } = await Promise.race([execP, timeoutP]);
      clearTimeout(timeoutId);
      done = true;
      const killed = await watchdog;
      if (killed.killed) return { ok: false, error: 'Sandbox memory limit exceeded', note: WATCHDOG_NOTE, killedByWatchdog: true, peakRssMB: killed.peakRssMB };
      return { ok: true, stdout: String(stdout ?? '').slice(0, 20000), stderr: String(stderr ?? '').slice(0, 2000), network: mode, limits: { memoryMB: limits.memoryMB, cpus: limits.cpus, pidsLimit: limits.pidsLimit } };
    } catch (err) {
      clearTimeout(timeoutId);
      done = true;
      const killed = await watchdog;
      if (killed.killed) return { ok: false, error: 'Sandbox memory limit exceeded', note: WATCHDOG_NOTE, killedByWatchdog: true, peakRssMB: killed.peakRssMB };
      return { ok: false, error: String(err.message ?? err).slice(0, 1000) };
    }
  });
}
