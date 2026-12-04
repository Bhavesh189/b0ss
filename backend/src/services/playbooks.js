/**
 * Deep per-bug-class playbooks — what "in depth to the last detail" means.
 *
 * A hunt must not stop at surface recon. For every in-scope target the agent
 * works through the playbooks that fit the target: it inspects EVERY
 * response (status, headers, cookies, body), EVERY request it can make, and
 * enumerates test cases per bug class instead of guessing one payload and
 * moving on. Each check names the method, the tools to use and what counts
 * as evidence — a candidate is only a bug after the verification step
 * (see verification.js) reproduces it.
 *
 * The agent consults these two ways: the compact block in its system prompt
 * (playbookPromptBlock) and the get_playbook tool, which returns the full
 * check list for one class against one target.
 *
 * NOTE: the playbooks use the installed tools (httpx, subfinder, nuclei,
 * ffuf, katana, dalfox, http_fetch, browser_open) for crawling and XSS
 * confirmation. katana 1.9.0 + dalfox 3.3.0 are checksum-verified in the
 * tools image (see backend/tools/README.md); dalfox is the v3 Rust rewrite,
 * so check `dalfox --help` for its flags before use.
 */
export const PLAYBOOKS = [
  {
    id: 'headers-cors-cookies',
    name: 'Headers, CORS & cookies',
    when: 'Every web target, first: read the headers before testing anything else.',
    checks: [
      { id: 'missing-headers', title: 'Missing security headers', method: 'http_probe + http_fetch: record every response header. Flag missing Strict-Transport-Security, Content-Security-Policy, X-Frame-Options / frame-ancestors, X-Content-Type-Options, Referrer-Policy, Permissions-Policy. A missing header is an observation, not a bug, until you show an exploit that needs it.', tools: ['http_probe', 'http_fetch'] },
      { id: 'cors', title: 'CORS misconfiguration', method: 'Send Origin: https://evil.example.com (and null, and the target origin with a trailing dot) to every API endpoint. Vulnerable only if Access-Control-Allow-Origin reflects an untrusted origin AND Access-Control-Allow-Credentials is true — then prove it by reading a credentialed response.', tools: ['http_fetch'] },
      { id: 'cookies', title: 'Cookie flags & session cookies', method: 'List every Set-Cookie: Secure, HttpOnly, SameSite, Path, Domain, Expires/Max-Age. Flag session cookies without Secure/HttpOnly/SameSite, overly broad Domain, or session ids that look predictable (short, sequential, timestamp-based).', tools: ['http_fetch', 'http_probe'] },
      { id: 'server-info', title: 'Information in headers', method: 'Note Server, X-Powered-By, X-AspNet-Version and any debug headers. Map the version to known CVEs with web_search; a version string alone is an observation.', tools: ['http_probe', 'web_search'] },
      { id: 'cache-headers', title: 'Cacheable sensitive responses', method: 'Check Cache-Control / Pragma on authenticated and token-bearing responses. A private response cached publicly (or via a shared cache) is testable: request it again without the cookie and see what comes back.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'auth-session',
    name: 'Auth & session',
    when: 'Any target with login, signup, password reset, OAuth or sessions.',
    checks: [
      { id: 'login-bruteforce', title: 'Login rate limiting & lockout', method: 'Try a handful of wrong passwords for a test account you own (never a real user). No lockout, no CAPTCHA and no delay after 10+ failures is a finding only if you can show credential stuffing is practical — note the exact count and timing.', tools: ['http_fetch'] },
      { id: 'reset-token', title: 'Password-reset token strength', method: 'Request a reset for your own test account. Is the token long and random? Does it expire? Is it leaked in the URL, in a referrer, or in the response? Never request a reset for anyone else.', tools: ['http_fetch'] },
      { id: 'session-fixation', title: 'Session fixation & rotation', method: 'Log in with a session id you hold from before login: does the id change after login (it must)? Log out: is the old session really dead? Log in on a second device: does the first session survive, and can it be revoked?', tools: ['http_fetch', 'browser_open'] },
      { id: 'oauth', title: 'OAuth / SSO checks', method: 'Test redirect_uri validation (open redirect via the OAuth flow), missing state parameter (CSRF on login), and code leakage through the referrer. Use only your own test accounts.', tools: ['http_fetch', 'browser_open'] },
      { id: 'jwt', title: 'JWT / token validation', method: 'Decode every token you are given (header.payload.signature). Try alg=none, a wrong signature, and a changed claim (role, user id). A token the server accepts without a valid signature is a critical finding — reproduce it twice.', tools: ['http_fetch'] },
      { id: 'mfa', title: 'MFA bypass', method: 'With MFA on for your test account: can login complete by skipping the MFA step, by replaying an old code, by brute-forcing the short code, or by using a "remember me" path that skips MFA?', tools: ['http_fetch', 'browser_open'] },
    ],
  },
  {
    id: 'idor-access-control',
    name: 'IDOR & access control',
    when: 'Any target with user ids, object ids, files or admin functions.',
    checks: [
      { id: 'idor-ids', title: 'Direct object reference', method: 'With TWO test accounts you own: create an object as A, then request it as B (same id, no other change). Try sequential ids, UUIDs from your own objects, and ids seen in responses. A 200 with A\'s data as B is the finding — save both requests.', tools: ['http_fetch'] },
      { id: 'idor-verbs', title: 'Verb and parameter tampering', method: 'Replay a read as POST/PUT/DELETE, change role/userId/isAdmin parameters, and remove parameters one at a time. A privilege change from a parameter the client controls is a finding.', tools: ['http_fetch'] },
      { id: 'admin-functions', title: 'Hidden admin / privileged endpoints', method: 'Enumerate /admin, /api/admin, /manage and the endpoints http_probe and ffuf find. Request each as a low-privilege test user: a 200 (not a redirect to login) is worth reproducing.', tools: ['ffuf', 'http_fetch'] },
      { id: 'file-access', title: 'File / path access', method: 'Request another user\'s file by name or id (only files your test accounts own or that are clearly meant to be private). Try ../ traversal only on paths that stay inside the application — never outside the target.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'xss',
    name: 'XSS (reflected, stored, DOM)',
    when: 'Any target that reflects input or stores user content.',
    checks: [
      { id: 'reflected-params', title: 'Reflected input in every parameter', method: 'For every parameter http_probe finds, inject a harmless marker (e.g. B0SSxssTEST) and see where it lands in the response: inside a tag, an attribute, a script block, or an event handler. Then craft the smallest working payload for that context and confirm it with a second, independent request (dalfox 3.3.0 is installed — run `dalfox --help` first, it is the v3 rewrite with new flags).', tools: ['http_fetch', 'dalfox'] },
      { id: 'stored', title: 'Stored XSS', method: 'Submit content (profile fields, comments, file names) as your test account, then view it as a second test account. Anything that executes in the second account\'s browser is stored XSS — prove it with browser_open, never with a real user.', tools: ['browser_open', 'http_fetch'] },
      { id: 'dom', title: 'DOM XSS', method: 'Find sinks in JavaScript (innerHTML, document.write, eval, location.hash flows) by reading the site\'s scripts with http_fetch, then feed the source (hash, query, postMessage) and watch whether it reaches the sink. Confirm in the headless browser.', tools: ['http_fetch', 'browser_open'] },
      { id: 'context', title: 'Context & encoding', method: 'For each reflection, note the exact context and what encoding the app applies. A payload that only works after double-encoding, or only inside a JSON string, is still XSS if it executes — record the exact request.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'ssrf',
    name: 'SSRF',
    when: 'Any target that fetches a URL you supply (webhooks, previews, imports, avatars).',
    checks: [
      { id: 'url-fetch', title: 'Server-side fetch of your URL', method: 'Point the fetch feature at a URL you control (your own test server or a public echo service). Does the server fetch it? What does it return — status, headers, body? Then try an internal address (127.0.0.1, 169.254.169.254): a fetch of internal metadata is critical. NEVER point it at the B0SS server, the database, or another user\'s service.', tools: ['http_fetch'] },
      { id: 'redirect-ssrf', title: 'Redirect & DNS rebinding paths', method: 'Give a URL that redirects to an internal address, and one whose DNS you control that first resolves public then internal. If the server follows either into the internal network, record the exact chain.', tools: ['http_fetch'] },
      { id: 'allowlist-bypass', title: 'Allowlist bypasses', method: 'If the feature allowlists hosts, try @ tricks (allowed@internal), URL parsing gaps (0x7f.0.0.1, 2130706433, [::1]), and open-redirect chains that end internal.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'open-redirect',
    name: 'Open redirect',
    when: 'Any redirect parameter (next, return, url, redirect, continue).',
    checks: [
      { id: 'redirect-param', title: 'Redirect parameter validation', method: 'For every redirect parameter, try an external https URL, a //evil.example.com URL, a javascript: URL, and a path that starts with ///. A redirect to an external host you do not control is the finding — record the request and the Location header.', tools: ['http_fetch'] },
      { id: 'oauth-redirect', title: 'Redirects in login / OAuth flows', method: 'Same tests inside login, logout and OAuth callback URLs: an open redirect there can steal tokens, so it rates higher than a plain one.', tools: ['http_fetch', 'browser_open'] },
    ],
  },
  {
    id: 'injection',
    name: 'Injection (SQL, NoSQL, command, template, LDAP)',
    when: 'Any target with search, filters, forms or database-backed input.',
    checks: [
      { id: 'error-based', title: 'Error-based detection', method: 'Send a single quote, a backslash and a broken operator to every input; compare the response with a clean one (status, length, timing, error text). A database error message naming the query is strong evidence — never extract data beyond proving the injection.', tools: ['http_fetch'] },
      { id: 'time-based', title: 'Time-based confirmation', method: 'Send a sleep payload (SLEEP(5), $where sleep, etc.) and measure: a consistent ~5s delay that a benign input does not cause confirms injection without reading data.', tools: ['http_fetch'] },
      { id: 'nosql', title: 'NoSQL / Mongo injection', method: 'Try JSON operators in parameters ({$ne: ""}, {$gt: ""}) and boolean logic that changes the result set. A changed result from an operator the app did not intend is the finding.', tools: ['http_fetch'] },
      { id: 'command', title: 'Command injection', method: 'Only where the app plausibly runs a shell (ping, nslookup, export, image tools): try ;, |, $() and backticks with a harmless marker command (e.g. echo B0SSMARKER). A marker in the output confirms it.', tools: ['http_fetch'] },
      { id: 'template', title: 'Template injection', method: 'Send {{7*7}} and ${7*7} to every text field that renders back. A 49 in the output means SSTI — then check what the template engine allows, without reading files or running commands outside the target.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'info-disclosure',
    name: 'Information disclosure',
    when: 'Every target: leftover files, verbose errors, and exposed data.',
    checks: [
      { id: 'exposed-files', title: 'Exposed files & backups', method: 'ffuf with the small wordlist + nuclei exposures templates: .env, .git/config, backup zips, .sql, config files, source maps. A file that returns real credentials or source is a finding; a 404-shaped response is not.', tools: ['ffuf', 'nuclei', 'http_fetch'] },
      { id: 'verbose-errors', title: 'Verbose errors & stack traces', method: 'Trigger 404s, bad ids and malformed input on every endpoint. Stack traces, query text, file paths or internal hostnames in an error page are disclosure — record the exact response.', tools: ['http_fetch'] },
      { id: 'api-exposure', title: 'API over-exposure', method: 'Read every API response in full: extra fields (password hashes, tokens, internal ids, other users\' data) that the UI never shows are disclosure. Compare the response as two different test users.', tools: ['http_fetch'] },
      { id: 'robots-sitemap', title: 'robots.txt & sitemaps', method: 'Read robots.txt, sitemap.xml and security.txt: disallowed paths are a map of interesting endpoints, not findings by themselves — test each one.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'subdomain-takeover',
    name: 'Subdomain takeover',
    when: 'Any domain with many subdomains (run subdomain_enum first).',
    checks: [
      { id: 'dangling-dns', title: 'Dangling DNS records', method: 'For every subdomain: check its CNAME/A. A CNAME to a service that no longer exists (unclaimed S3/GitHub Pages/Heroku/cloud host, NXDOMAIN, "no such app" page) is a takeover candidate — verify the service really is unclaimed before claiming anything.', tools: ['subdomain_enum', 'dns_lookup', 'http_probe', 'nuclei'] },
      { id: 'takeover-templates', title: 'Takeover templates', method: 'Run the nuclei takeovers templates against the enumerated subdomains (rate-limited). A template hit is a candidate, not a finding, until the service response is confirmed by hand.', tools: ['nuclei', 'http_probe'] },
    ],
  },
  {
    id: 'business-logic',
    name: 'Business logic',
    when: 'Any target with money, quantities, states, or workflows (checkout, coupons, votes, invites).',
    checks: [
      { id: 'price-quantity', title: 'Price & quantity manipulation', method: 'With your own test account and a test purchase (never a real payment): change price, quantity (0, negative, huge), currency and discount parameters. A checkout that accepts a changed price is a finding — stop before paying.', tools: ['http_fetch'] },
      { id: 'race-condition', title: 'Race conditions', method: 'Send the same state-changing request twice at once (coupon use, voucher claim, balance spend) as your test account. Both succeeding where only one should is a finding — use the smallest repeat count that shows it.', tools: ['http_fetch'] },
      { id: 'workflow-skip', title: 'Workflow / state skipping', method: 'Skip steps: go straight to step 3 of a multi-step flow, replay an old step, or reuse a one-time token twice. A flow that accepts an out-of-order step is a finding.', tools: ['http_fetch', 'browser_open'] },
      { id: 'rate-abuse', title: 'Rate limits on business actions', method: 'Repeat a business action (invite send, vote, referral, coupon generation) many times as your test account. No limit where one clearly belongs is an observation; a limit you can bypass (new session, header change) is a finding.', tools: ['http_fetch'] },
    ],
  },
];

export function listPlaybooks() {
  return PLAYBOOKS.map((p) => ({ id: p.id, name: p.name, when: p.when, checks: p.checks.length }));
}

export function getPlaybook(id) {
  return PLAYBOOKS.find((p) => p.id === String(id ?? '')) ?? null;
}

/**
 * Enumerates the test cases for one bug class against one target: the agent
 * substitutes the discovered values (parameter names, ids, URLs) into the
 * templated cases instead of inventing them.
 */
export function enumerateChecks(bugClass, target) {
  const playbook = getPlaybook(bugClass);
  if (!playbook) return { ok: false, error: `No playbook: ${bugClass}. Use one of: ${PLAYBOOKS.map((p) => p.id).join(', ')}.` };
  const t = String(target ?? '').slice(0, 200);
  return {
    ok: true,
    bugClass: playbook.id,
    name: playbook.name,
    target: t,
    appliesWhen: playbook.when,
    cases: playbook.checks.map((c) => ({
      id: c.id,
      title: c.title,
      method: c.method,
      tools: c.tools,
      target: t,
      status: 'not-run',
    })),
  };
}

/** Compact playbook block for the agent's system prompt. */
export function playbookPromptBlock() {
  const lines = PLAYBOOKS.map((p) => `- ${p.name} (${p.id}): ${p.when} ${p.checks.length} checks — call get_playbook for the full list.`);
  return [
    'DEEP HUNTING — do not stop at surface recon. For every in-scope target, work through the playbooks that fit it and inspect EVERY response (status, headers, cookies, body) and EVERY request you can make. Enumerate test cases per bug class with get_playbook; a class is done only when its checks ran or you recorded why one does not apply.',
    ...lines,
    'VERIFICATION (non-negotiable): a candidate is NOT a bug until you reproduce it (verify_finding with reproduction steps and reproduced=true). Anything you could not reproduce is an UNVERIFIED observation: record it with record_observation and label it unverified in the report — never present it as a bug.',
    'END EVERY HUNT WITH A REPORT: call write_report before hunt_complete (confirmed findings with proof, plus the unverified observations labelled as such). If the hunt ends without findings, the report still says so: what was tested, what was not found, and what is left.',
  ].join('\n');
}
