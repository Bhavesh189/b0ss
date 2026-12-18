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
      { id: 'price-quantity', title: 'Price & quantity manipulation', method: 'With your own test account and a test purchase (never a real payment): change price, quantity (0, negative, huge), currency and discount parameters. A checkout that accepts a changed price is a candidate — stop before paying, never complete a real-money checkout; declare the workflow in business_logic and let the executor judge invariants in code.', tools: ['business_logic', 'http_fetch'] },
      { id: 'race-condition', title: 'Race conditions', method: 'Send the same state-changing request twice at once (coupon use, voucher claim, balance spend) as your test account. Both succeeding where only one should is a finding — use the smallest repeat count that shows it.', tools: ['business_logic', 'http_fetch'] },
      { id: 'workflow-skip', title: 'Workflow / state skipping', method: 'Skip steps: go straight to step 3 of a multi-step flow, replay an old step, or reuse a one-time token twice. A flow that accepts an out-of-order step is a finding.', tools: ['business_logic', 'http_fetch', 'browser_open'] },
      { id: 'rate-abuse', title: 'Rate limits on business actions', method: 'Repeat a business action (invite send, vote, referral, coupon generation) many times as your test account. No limit where one clearly belongs is an observation; a limit you can bypass (new session, header change) is a finding.', tools: ['business_logic', 'http_fetch'] },
    ],
  },
  {
    id: 'sqli',
    name: 'SQL injection',
    when: 'Any target with search, filters, forms or database-backed input.',
    checks: [
      { id: 'error-based', title: 'Error-based detection', method: 'http_fetch: send a single quote, a backslash and a broken operator to every input; compare the response with a clean one (status, length, timing, error text). A database error message naming the query is strong evidence — never extract data beyond proving the injection.', tools: ['http_fetch'] },
      { id: 'union-based', title: 'UNION-based confirmation', method: 'http_fetch: determine the column count with ORDER BY, then UNION SELECT NULLs to find a column that reflects. Extract only a marker (e.g. the database version string) to prove read access — never dump tables or rows.', tools: ['http_fetch'] },
      { id: 'boolean-blind', title: 'Boolean-based blind injection', method: 'http_fetch: send true/false conditions (1=1 vs 1=2) and compare the responses. A consistent difference between the true and false cases confirms injection without reading data.', tools: ['http_fetch'] },
      { id: 'time-based', title: 'Time-based confirmation', method: 'http_fetch: send a sleep payload (SLEEP(5), pg_sleep(5), BENCHMARK) and measure. A consistent ~5s delay that a benign input does not cause confirms injection.', tools: ['http_fetch'] },
      { id: 'second-order', title: 'Second-order injection', method: 'http_fetch: store a payload in a field that is used later (profile fields, imports, saved searches) and watch where it executes. A stored value that breaks a later query is second-order SQLi — record both requests.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'nosqli',
    name: 'NoSQL injection',
    when: 'Any target backed by MongoDB or another NoSQL store (JSON APIs, login forms).',
    checks: [
      { id: 'operator-injection', title: 'JSON operator injection', method: 'http_fetch: try JSON operators in parameters ({"$ne": ""}, {"$gt": ""}, {"$regex": ""}). A changed result set from an operator the app did not intend is the finding.', tools: ['http_fetch'] },
      { id: 'boolean-blind', title: 'Boolean-based blind NoSQLi', method: 'http_fetch: send $where / JavaScript expressions that flip true and false and compare the responses. A consistent difference confirms injection.', tools: ['http_fetch'] },
      { id: 'timing', title: 'Time-based confirmation', method: 'http_fetch: send a $where sleep payload and measure. A consistent delay that a benign input does not cause confirms injection without reading data.', tools: ['http_fetch'] },
      { id: 'auth-bypass', title: 'Login bypass with operators', method: 'http_fetch: on your own test account only, try operator payloads in the login fields (e.g. a username of {"$ne": null}). A login without valid credentials is critical — reproduce it twice.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'xxe',
    name: 'XXE (XML External Entity)',
    when: 'Any target that accepts XML (uploads, APIs, SOAP, document imports, SVG).',
    checks: [
      { id: 'classic-xxe', title: 'Classic XXE', method: 'http_fetch: submit XML with an external entity pointing at a URL you control (your own test server). If the server fetches your URL, XXE is confirmed. Never ask for a real secret file — use a marker host you control.', tools: ['http_fetch'] },
      { id: 'blind-xxe', title: 'Blind XXE (out-of-band)', method: 'http_fetch: use parameter entities that call back to your own test server when no content is returned. A callback to your server confirms blind XXE.', tools: ['http_fetch'] },
      { id: 'svg-xxe', title: 'XXE via SVG upload', method: 'http_fetch: upload an SVG (test account only) containing an external entity and see whether rendering it fetches your URL. A fetch proves XXE in the image pipeline.', tools: ['http_fetch'] },
      { id: 'error-based', title: 'Error-based XXE', method: 'http_fetch: send a malformed or undefined entity and read the error. An error that leaks parser details, file paths or file content is disclosure and a strong XXE signal.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'ssti',
    name: 'SSTI (Server-Side Template Injection)',
    when: 'Any target that renders user text back (names, templates, emails, previews).',
    checks: [
      { id: 'detection', title: 'Template syntax detection', method: 'http_fetch: send {{7*7}}, ${7*7}, #{7*7} and *{7*7} to every text field that renders back. A 49 in the output means SSTI — then identify the engine from the error text and known payloads.', tools: ['http_fetch'] },
      { id: 'engine-fingerprint', title: 'Engine fingerprinting', method: 'http_fetch: use engine-specific probes (e.g. {{7*"7"}} gives 49 in one engine and 7777777 in another) to name the template engine. Record which syntax evaluated.', tools: ['http_fetch'] },
      { id: 'sandbox-escape', title: 'Sandbox escape (read-only proof)', method: 'http_fetch: try attribute access that prints a marker (config or class info) without reading files or running commands outside the target. A marker returned proves code-execution context.', tools: ['http_fetch'] },
      { id: 'stored-ssti', title: 'Stored SSTI', method: 'http_fetch + browser_open: put payloads in fields that render later (names, templates, emails) and view them as a second test account. Evaluation in the second account proves stored SSTI.', tools: ['http_fetch', 'browser_open'] },
    ],
  },
  {
    id: 'command-injection',
    name: 'OS command injection',
    when: 'Any target that plausibly runs a shell (ping, nslookup, export, image tools, diagnostics).',
    checks: [
      { id: 'separator-detection', title: 'Separator detection', method: 'http_fetch: try ;, |, &&, $() and backticks with a harmless marker command (echo B0SSMARKER) where the app plausibly runs a shell. A marker in the output confirms it.', tools: ['http_fetch'] },
      { id: 'blind-timing', title: 'Blind timing confirmation', method: 'http_fetch: inject sleep 5 or ping -c 5 127.0.0.1 as the command. A consistent ~5s delay confirms blind injection without any output channel.', tools: ['http_fetch'] },
      { id: 'blind-oob', title: 'Blind out-of-band confirmation', method: 'oob_canary create (label the probe), embed the canary URL in the payload via http_fetch, then oob_canary check. A hit only your payload could know confirms blind execution/fetch without any output channel; correlate timing and rule out your own fetch.', tools: ['oob_canary', 'http_fetch'] },
      { id: 'argument-injection', title: 'Argument injection', method: 'http_fetch: pass extra flags (--help, -oProxyCommand) where user input becomes a command argument. A flag the app did not intend being honoured is the finding.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'csrf',
    name: 'CSRF',
    when: 'Any target with state-changing requests (profile, transfer, delete, settings).',
    checks: [
      { id: 'no-token', title: 'State change without a token', method: 'http_fetch: replay a state-changing request as your test account with the token removed or changed. Success without a valid token is the finding.', tools: ['http_fetch'] },
      { id: 'token-validation-gaps', title: 'Token validation gaps', method: 'http_fetch: try a token from another session, an empty token, a token in the wrong parameter, and a GET instead of POST. Any accepted variant weakens the defence — record which one worked.', tools: ['http_fetch'] },
      { id: 'referer-origin-checks', title: 'Referer / Origin check gaps', method: 'http_fetch: if the defence is Referer/Origin checking, try a missing header, a same-site subdomain, and a null origin. An accepted request is the finding.', tools: ['http_fetch'] },
      { id: 'login-csrf', title: 'Login CSRF', method: 'http_fetch + browser_open: log in as your test account via a cross-site form post. If the session is set without a token, an attacker can fix a victim session — prove it with your own accounts only.', tools: ['http_fetch', 'browser_open'] },
    ],
  },
  {
    id: 'clickjacking',
    name: 'Clickjacking',
    when: 'Any target with sensitive pages (settings, delete, payment, consent) that could be framed.',
    checks: [
      { id: 'framing', title: 'Page can be framed', method: 'http_fetch + browser_open: load a sensitive page in an iframe from a page you control. If it renders without X-Frame-Options or frame-ancestors denial, it is frameable.', tools: ['http_fetch', 'browser_open'] },
      { id: 'overlay-proof', title: 'Overlay click proof', method: 'browser_open: overlay a decoy button over the framed action and confirm a click lands on the target action (your own test account only). A click that performs the action is the finding.', tools: ['browser_open'] },
      { id: 'frame-buster-gaps', title: 'Frame-buster bypass', method: 'browser_open: check for JavaScript frame-busters and whether they can be bypassed (sandbox attribute, double framing). A bypass that still frames the page is the finding.', tools: ['browser_open'] },
    ],
  },
  {
    id: 'dom-xss',
    name: 'DOM XSS',
    when: 'Any target with client-side JavaScript that reads user-controlled sources.',
    checks: [
      { id: 'source-sink-mapping', title: 'Source and sink mapping', method: 'http_fetch: read the site scripts and list sources (location.hash, query string, postMessage, storage) and sinks (innerHTML, document.write, eval, insertAdjacentHTML).', tools: ['http_fetch'] },
      { id: 'hash-flow', title: 'Hash / query flow to sink', method: 'http_fetch + browser_open: feed the source (hash or query) with a marker and watch whether it reaches the sink. Confirm execution in the headless browser.', tools: ['http_fetch', 'browser_open'] },
      { id: 'postmessage-sinks', title: 'postMessage sinks', method: 'browser_open: send postMessage payloads from a page you control to the target origin and watch the sink. An executed payload from an untrusted origin is the finding.', tools: ['browser_open'] },
      { id: 'library-sinks', title: 'Library sinks (jQuery, Angular)', method: 'http_fetch: check the bundled JavaScript for known unsafe sinks (jQuery .html(), Angular $sce bypasses, template literals). Confirm each one by feeding its source.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'directory-traversal',
    name: 'Path traversal',
    when: 'Any target with file parameters (download, image, template, language, include).',
    checks: [
      { id: 'dot-dot-slash', title: 'Dot-dot-slash traversal', method: 'http_fetch: try ../, ..;/, ..%2f and ....// against file parameters. A file outside the intended directory returned is the finding — stay inside the application and use a marker file from your own test account area, never a system secret.', tools: ['http_fetch'] },
      { id: 'encoding-variants', title: 'Encoding variants', method: 'http_fetch: try URL-encoded, double-encoded, UTF-8 overlong and null-byte variants of the traversal. Any variant that escapes the directory is the finding.', tools: ['http_fetch'] },
      { id: 'absolute-path', title: 'Absolute path access', method: 'http_fetch: try absolute paths in the parameter (the app own config path or a known public file). A returned file confirms the parameter is not confined.', tools: ['http_fetch'] },
      { id: 'zip-slip', title: 'Zip Slip on archive upload', method: 'http_fetch: if the app unpacks archives you upload (test account only), include a ../ entry and see where it lands. A file written outside the extraction directory is the finding.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'file-upload',
    name: 'File upload vulnerabilities',
    when: 'Any target that accepts file uploads (avatars, documents, images, imports).',
    checks: [
      { id: 'extension-bypass', title: 'Extension bypass', method: 'http_fetch: upload (test account only) script files with double extensions, case changes, null bytes and content-type changes. A file the server executes or serves as HTML is the finding.', tools: ['http_fetch'] },
      { id: 'content-type-validation', title: 'Content-Type validation gaps', method: 'http_fetch: send a script with an image content-type and an image with a script content-type. Acceptance of mismatched content shows the check is client-side only.', tools: ['http_fetch'] },
      { id: 'stored-html-svg', title: 'Stored HTML / SVG', method: 'http_fetch + browser_open: upload HTML/SVG that runs script when viewed, then view it as a second test account. Execution in the second account browser is stored XSS via upload.', tools: ['http_fetch', 'browser_open'] },
      { id: 'path-and-overwrite', title: 'Path and overwrite via filename', method: 'http_fetch: try ../ in the filename and the name of an existing file. A file written outside the upload directory or overwriting another user file is the finding.', tools: ['http_fetch'] },
      { id: 'size-limits', title: 'Missing size limits', method: 'http_fetch: send an oversized upload in the smallest form that shows the limit is missing — stop at the first sign and never fill the disk.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'jwt',
    name: 'JWT attacks',
    when: 'Any target that uses JSON Web Tokens (Authorization: Bearer, cookies).',
    checks: [
      { id: 'alg-none', title: 'alg=none acceptance', method: 'http_fetch: strip the signature and set alg to none. Acceptance without a valid signature is critical — reproduce it twice.', tools: ['http_fetch'] },
      { id: 'weak-secret', title: 'Weak HMAC secret', method: 'http_fetch: try common secrets (secret, the app name, empty) with HS256 and a forged claim (role admin). Acceptance proves a weak key.', tools: ['http_fetch'] },
      { id: 'alg-confusion', title: 'Algorithm confusion (RS256 -> HS256)', method: 'http_fetch: take an RS256 public key and sign HS256 with it. Acceptance is the finding.', tools: ['http_fetch'] },
      { id: 'claim-tampering', title: 'Claim tampering', method: 'http_fetch: change role, user id or exp in the payload and send it unsigned. Any accepted tampered claim is the finding.', tools: ['http_fetch'] },
      { id: 'kid-jku-abuse', title: 'kid / jku header abuse', method: 'http_fetch: try a kid path traversal and a jku pointing at a URL you control. A token verified against your key is critical.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'oauth',
    name: 'OAuth vulnerabilities',
    when: 'Any target with OAuth / SSO login (Login with Google, GitHub, and similar).',
    checks: [
      { id: 'redirect-uri-validation', title: 'redirect_uri validation', method: 'http_fetch + browser_open: try an open redirect via redirect_uri (external host, //evil, trailing dot, path confusion). A code or token sent to a host you control is the finding.', tools: ['http_fetch', 'browser_open'] },
      { id: 'missing-state', title: 'Missing state parameter', method: 'http_fetch + browser_open: start the flow without a state parameter. If login completes, CSRF on login is possible — prove it with your own test accounts only.', tools: ['http_fetch', 'browser_open'] },
      { id: 'code-leakage', title: 'Authorisation code leakage', method: 'http_fetch: check whether the code appears in the referrer, in logs, or in a redirect to a third party. A leaked code is the finding.', tools: ['http_fetch'] },
      { id: 'implicit-flow-tokens', title: 'Tokens in the URL fragment', method: 'http_fetch + browser_open: check implicit-flow tokens in the fragment for logging or referrer leakage to third parties. A leaked token is the finding.', tools: ['http_fetch', 'browser_open'] },
      { id: 'scope-escalation', title: 'Scope escalation', method: 'http_fetch: request extra scopes or change the scope in the authorisation request. Granted scopes beyond what the client should have are the finding.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'http-request-smuggling',
    name: 'HTTP request smuggling',
    when: 'Any target behind a front-end proxy / load balancer (most production apps).',
    checks: [
      { id: 'cl-te', title: 'CL.TE smuggling', method: 'http_fetch: send Content-Length plus Transfer-Encoding: chunked with a smuggled request. A second response or timeout pattern showing the front-end and back-end disagree is the finding.', tools: ['http_fetch'] },
      { id: 'te-cl', title: 'TE.CL smuggling', method: 'http_fetch: send Transfer-Encoding plus Content-Length with obfuscated TE headers (spaces, underscores, duplicate headers). Disagreement between the two layers shows the desync.', tools: ['http_fetch'] },
      { id: 'timing-confirmation', title: 'Timing confirmation', method: 'http_fetch: smuggle a request that delays the response or returns a 404 for a marker path you chose. A consistent timing difference confirms the smuggle without poisoning others — use a marker path and stop immediately.', tools: ['http_fetch'] },
      { id: 'duplicate-headers', title: 'Duplicate Content-Length', method: 'http_fetch: send duplicate Content-Length headers with different values. The back-end honouring a different value than the front-end is the finding.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'web-cache-poisoning',
    name: 'Web cache poisoning',
    when: 'Any target behind a cache / CDN (check for Age, X-Cache, or CDN headers).',
    checks: [
      { id: 'unkeyed-inputs', title: 'Unkeyed input poisoning', method: 'http_fetch: add unkeyed headers and parameters (X-Forwarded-Host, unusual query params, Accept) and see whether the response changes and gets cached. A poisoned response served to a second, clean request is the finding.', tools: ['http_fetch'] },
      { id: 'cache-key-probes', title: 'Cache-key probing', method: 'http_fetch: test which headers and params are keyed by requesting the same URL with different values and comparing cache headers (Age, X-Cache). An unkeyed input that changes the body is the candidate.', tools: ['http_fetch'] },
      { id: 'reflected-poison', title: 'Reflected input poisoning', method: 'http_fetch: inject a harmless marker into an unkeyed input that reflects in the body. If a clean request then returns the marker, the cache is poisoned — use a harmless marker and report it so it can be purged.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'host-header',
    name: 'Host header injection',
    when: 'Any target that uses the Host header (password reset, links, caching, routing).',
    checks: [
      { id: 'password-reset-poisoning', title: 'Password-reset poisoning', method: 'http_fetch: request a reset for your own test account with a Host header pointing at a host you control. A reset link to your host is the finding.', tools: ['http_fetch'] },
      { id: 'cache-poisoning-via-host', title: 'Cache poisoning via Host', method: 'http_fetch: send a Host value that reflects in the page or in cached content. A second clean request returning your host shows cache poisoning.', tools: ['http_fetch'] },
      { id: 'routing-bypass', title: 'Routing bypass via Host', method: 'http_fetch: try Host values (internal hostnames, localhost, 127.0.0.1) that route to a different app or admin panel. An internal app reached via Host is the finding.', tools: ['http_fetch'] },
      { id: 'x-forwarded-host', title: 'X-Forwarded-Host override', method: 'http_fetch: try X-Forwarded-Host and X-Host overriding Host in reset links and redirects. A link to your host is the finding.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'websockets',
    name: 'WebSockets',
    when: 'Any target with live features (chat, notifications, live updates, collaboration).',
    checks: [
      { id: 'handshake-auth', title: 'Handshake authentication', method: 'http_fetch: connect without the session cookie or with a tampered token. A connection accepted without valid auth is the finding.', tools: ['http_fetch'] },
      { id: 'csrf-on-handshake', title: 'CSRF on the handshake', method: 'browser_open: open the socket cross-origin from a page you control while logged in as your test account. If the socket connects, CSRF on the handshake is possible.', tools: ['browser_open'] },
      { id: 'message-injection', title: 'Cross-user message injection', method: 'http_fetch: send messages carrying other users ids or channels as your test account. Receiving or affecting another user data is the finding.', tools: ['http_fetch'] },
      { id: 'xss-via-messages', title: 'XSS via WebSocket messages', method: 'http_fetch + browser_open: send a marker payload through the socket and see whether the client renders it unsafely (innerHTML). Execution in the second test account browser is stored XSS via WebSocket.', tools: ['http_fetch', 'browser_open'] },
    ],
  },
  {
    id: 'graphql-api',
    name: 'GraphQL API',
    when: 'Any target with a GraphQL endpoint (/graphql, /api/graphql, or a query in the body).',
    checks: [
      { id: 'introspection', title: 'Introspection enabled', method: 'http_fetch: query __schema and __type on the endpoint. A full schema returned in production is disclosure — use it to map queries, not to extract data.', tools: ['http_fetch'] },
      { id: 'depth-complexity', title: 'Query depth and complexity', method: 'http_fetch: send deeply nested queries and aliases. No depth or complexity limit (a query that times out or exhausts the server) is a DoS finding — stop at the first sign.', tools: ['http_fetch'] },
      { id: 'batching', title: 'Query batching', method: 'http_fetch: send an array of queries in one request. No limit on batch size is an observation, and a batch that bypasses rate limits is a finding.', tools: ['http_fetch'] },
      { id: 'authz-per-field', title: 'Authorisation per field', method: 'http_fetch: request fields of another user object (test accounts only) via a query. Data returned for the other user is BOLA via GraphQL.', tools: ['http_fetch'] },
      { id: 'idor-via-mutations', title: 'IDOR via mutations', method: 'http_fetch: run mutations (update, delete) with another user id. Success as the wrong user is the finding.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'race-conditions',
    name: 'Race conditions',
    when: 'Any target with limited resources (coupons, vouchers, stock, balances, single-use codes).',
    checks: [
      { id: 'parallel-replay', title: 'Parallel replay of a state change', method: 'http_fetch: send the same state-changing request (coupon use, voucher claim, balance spend, vote) twice at once as your test account. Both succeeding where only one should is the finding.', tools: ['http_fetch'] },
      { id: 'limit-bypass', title: 'Limited-resource bypass', method: 'http_fetch: redeem or use a limited resource in parallel (single-use code, limited stock). A second success shows the check is not atomic.', tools: ['http_fetch'] },
      { id: 'rate-limit-race', title: 'Rate-limit race', method: 'http_fetch: burst requests at a rate-limit boundary. Requests that slip past the limit show the counter is not synchronised.', tools: ['http_fetch'] },
      { id: 'password-reset-race', title: 'Password-reset token race', method: 'http_fetch: request two resets in parallel for your own test account and use both tokens. Both working shows single-use is not enforced.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'prototype-pollution',
    name: 'Prototype pollution',
    when: 'Any target with client-side JavaScript that merges JSON (or a Node.js backend).',
    checks: [
      { id: 'json-pollution', title: 'JSON prototype pollution', method: 'http_fetch: send {"__proto__": {"polluted": "B0SSMARKER"}} (and constructor/prototype variants) to every JSON endpoint. A new property appearing on a fresh object proves pollution — use a harmless marker.', tools: ['http_fetch'] },
      { id: 'client-side-pollution', title: 'Client-side pollution', method: 'http_fetch + browser_open: pollute via query or hash merge in the site JavaScript. A polluted property changing app behaviour (e.g. isAdmin) is the finding.', tools: ['http_fetch', 'browser_open'] },
      { id: 'pollution-to-xss', title: 'Pollution to XSS', method: 'browser_open: check whether a polluted property flows into a sink (innerHTML, script src). Execution confirms the chain.', tools: ['browser_open'] },
      { id: 'merge-function-audit', title: 'Merge function audit', method: 'http_fetch: find deep-merge or recursive-assign code in the JavaScript and confirm it merges __proto__ without a guard by testing it directly.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'insecure-deserialization',
    name: 'Insecure deserialization',
    when: 'Any target that passes serialised objects (cookies, tokens, request bodies, caches).',
    checks: [
      { id: 'format-detection', title: 'Serialisation format detection', method: 'http_fetch: identify the format (Java, PHP, Python pickle, JSON with type hints) from cookies, tokens and request bodies. Note which deserialiser is in play.', tools: ['http_fetch'] },
      { id: 'tamper-proof', title: 'Tampered object acceptance', method: 'http_fetch: change a field in a serialised object (role, balance, user id) and re-send it. Acceptance of a tampered object is the finding.', tools: ['http_fetch'] },
      { id: 'gadget-probes', title: 'Gadget probes (marker only)', method: 'http_fetch: only where the format allows object instantiation, try a harmless marker gadget (a class that prints a marker). Never run a real exploit chain — a marker returned proves attacker-controlled deserialisation.', tools: ['http_fetch'] },
      { id: 'signature-check', title: 'Missing signature on serialised data', method: 'http_fetch: check whether serialised data is signed or MACd. Unsigned data the server trusts is the finding.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'crypto-failures',
    name: 'Cryptographic failures',
    when: 'Every target: transport, tokens, hashes and randomness.',
    checks: [
      { id: 'transport', title: 'Plain-HTTP transport', method: 'http_fetch + http_probe: check whether sensitive pages work over plain http and whether HSTS is missing. A login over plain http is the finding.', tools: ['http_fetch', 'http_probe'] },
      { id: 'weak-tls', title: 'Weak TLS configuration', method: 'tls_check: probe for old protocols and ciphers (TLS 1.0/1.1, RC4, 3DES, export ciphers). Acceptance of a weak protocol or cipher is the finding.', tools: ['tls_check'] },
      { id: 'weak-hashing', title: 'Weak password hashing', method: 'http_fetch: where the app exposes hashes or tokens, note the algorithm. MD5, SHA1, short or unsalted hashes are weak — record the algorithm and why it is weak.', tools: ['http_fetch'] },
      { id: 'randomness', title: 'Predictable tokens and ids', method: 'http_fetch: check whether tokens or ids are sequential, timestamps, or short. Predict the next one for your own test account and prove it.', tools: ['http_fetch'] },
      { id: 'hardcoded-secrets', title: 'Hardcoded secrets in responses', method: 'http_fetch: look for secrets or keys in JavaScript, responses, and publicly served files. A working key is a finding — never use it beyond proof.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'security-misconfiguration',
    name: 'Security misconfiguration',
    when: 'Every target: defaults, debug pages, and enabled features.',
    checks: [
      { id: 'default-credentials', title: 'Default credentials', method: 'http_fetch: try default admin/admin and vendor defaults on admin panels (test-account scope only). A login with defaults is critical.', tools: ['http_fetch'] },
      { id: 'debug-enabled', title: 'Debug pages enabled', method: 'http_fetch: trigger errors and look for debug pages, stack traces, and debug endpoints (/debug, /actuator, /.env). A debug page exposing internals is the finding.', tools: ['http_fetch'] },
      { id: 'verbose-headers', title: 'Verbose version headers', method: 'http_probe + web_search: record Server, X-Powered-By, and debug headers naming exact versions, then map each version to known CVEs.', tools: ['http_probe', 'web_search'] },
      { id: 'unnecessary-features', title: 'Unnecessary features enabled', method: 'http_fetch: test enabled methods (PUT, DELETE, TRACE), directory listing, and test endpoints. A method or endpoint that should not be live is the finding.', tools: ['http_fetch'] },
      { id: 'cloud-metadata', title: 'Cloud metadata via URL fetch', method: 'http_fetch: only where the app fetches URLs you supply, check whether the internal metadata address is reachable from the app fetch feature (see ssrf). Never probe the B0SS server or the database.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'vulnerable-components',
    name: 'Vulnerable and outdated components',
    when: 'Every target: libraries, frameworks, and server software versions.',
    checks: [
      { id: 'version-enumeration', title: 'Version enumeration', method: 'http_fetch + http_probe: collect every library and framework version from JavaScript bundles, headers, and responses. List each one with its exact version string.', tools: ['http_fetch', 'http_probe'] },
      { id: 'cve-mapping', title: 'CVE mapping', method: 'web_search: map each version to known CVEs. A version with a public exploitable CVE is a candidate — confirm the vulnerable code path is reachable before claiming it.', tools: ['web_search'] },
      { id: 'js-supply-chain', title: 'JavaScript supply chain', method: 'http_fetch: check bundled JavaScript for known-vulnerable libraries (jQuery, lodash, Angular) with public exploits. A reachable vulnerable function is the finding.', tools: ['http_fetch'] },
      { id: 'outdated-admin-panels', title: 'End-of-life versions serving logins', method: 'http_fetch: read version strings on admin and login pages. An end-of-life version still serving logins is the finding.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'logging-monitoring',
    name: 'Logging and monitoring failures',
    when: 'Every target: failed logins, attack patterns, and sensitive data in responses.',
    checks: [
      { id: 'login-failure-logging', title: 'Failed logins not recorded', method: 'http_fetch: perform failed logins as your test account and check whether the app records them (rate-limit messages, lockout, alerts). No record after many failures is an observation.', tools: ['http_fetch'] },
      { id: 'alerting-gaps', title: 'No alerting on attack patterns', method: 'http_fetch: trigger an obvious attack pattern (many 404s, injection probes) as your test account and see whether anything blocks or alerts. No response to a clear attack pattern is an observation — note the exact count and timing.', tools: ['http_fetch'] },
      { id: 'sensitive-data-in-logs', title: 'Sensitive data in responses', method: 'http_fetch: check error pages and responses for tokens or passwords echoed back. A credential in a response is disclosure.', tools: ['http_fetch'] },
      { id: 'log-injection', title: 'Log injection', method: 'http_fetch: submit newlines or fake log lines in fields that get logged, only where you can see the log output (e.g. an admin view you own). A forged log line is the finding.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'api-bola',
    name: 'API: Broken Object Level Authorisation (BOLA)',
    when: 'Any API with object ids (users, orders, files, records).',
    checks: [
      { id: 'id-enumeration', title: 'Cross-user object access', method: 'http_fetch: list your own objects ids, then request another user id (test accounts only) on every API endpoint. A 200 with the other user data is the finding.', tools: ['http_fetch'] },
      { id: 'predictable-ids', title: 'Predictable ids', method: 'http_fetch: check for sequential or guessable ids. Prove it by requesting a neighbouring id as the wrong user.', tools: ['http_fetch'] },
      { id: 'verb-matrix', title: 'Verb matrix on another user object', method: 'http_fetch: replay GET as PUT, DELETE, or PATCH on another user object. A successful write is the finding.', tools: ['http_fetch'] },
      { id: 'nested-objects', title: 'Nested object ids', method: 'http_fetch: test object ids inside nested resources (/users/{id}/orders/{oid}). A nested id of another user returned is the finding.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'api-broken-auth',
    name: 'API: Broken authentication',
    when: 'Any API with tokens, sessions, or login endpoints.',
    checks: [
      { id: 'token-predictability', title: 'Predictable API tokens', method: 'http_fetch: check whether tokens are sequential, timestamps, or short. Predict your own test account next token and prove it.', tools: ['http_fetch'] },
      { id: 'no-expiry', title: 'Tokens that never expire', method: 'http_fetch: test whether a token from long ago is still accepted. A token with no expiry that still works is the finding.', tools: ['http_fetch'] },
      { id: 'auth-bypass-variants', title: 'Authentication bypass variants', method: 'http_fetch: try a missing Authorization header, an empty token, "Bearer null", and a token in the wrong place. Any accepted variant is the finding.', tools: ['http_fetch'] },
      { id: 'brute-force', title: 'No brute-force protection', method: 'http_fetch: try a handful of wrong credentials for your own test account and note the exact count and timing. No lockout, CAPTCHA, or delay after many failures is a finding only if credential stuffing is practical.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'api-excessive-data-exposure',
    name: 'API: Excessive data exposure',
    when: 'Any API that returns objects (lists, profiles, search results).',
    checks: [
      { id: 'full-response-read', title: 'Full response read', method: 'http_fetch: read every API response in full. Fields the UI never shows (hashes, tokens, internal ids, other users data) are disclosure.', tools: ['http_fetch'] },
      { id: 'generic-endpoints', title: 'Generic endpoints returning all fields', method: 'http_fetch: test endpoints that return all fields (/api/users, /api/me with admin fields). A field that should be filtered is the finding.', tools: ['http_fetch'] },
      { id: 'compare-users', title: 'Compare responses across users', method: 'http_fetch: call the same endpoint as two test users. Data that leaks the other user fields is the finding.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'api-rate-limit',
    name: 'API: Lack of rate limiting',
    when: 'Any API with login, reset, search, creation, or messaging endpoints.',
    checks: [
      { id: 'endpoint-burst', title: 'Endpoint burst test', method: 'http_fetch: burst requests (20-50) at login, reset, search, and creation endpoints as your test account. No limit where one belongs is an observation, and a bypass (new session, header change) is a finding.', tools: ['http_fetch'] },
      { id: 'resource-exhaustion', title: 'Resource exhaustion via creation', method: 'http_fetch: create many objects or send many messages as your test account. No limit on creation is a finding only if you can show real cost — stop at a small number.', tools: ['http_fetch'] },
      { id: 'bypass-variants', title: 'Rate-limit bypass variants', method: 'http_fetch: try X-Forwarded-For, different user-agents, and case changes. A variant that resets the counter is the finding.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'api-mass-assignment',
    name: 'API: Mass assignment',
    when: 'Any API with create or update endpoints that take JSON bodies.',
    checks: [
      { id: 'extra-fields', title: 'Extra fields on create / update', method: 'http_fetch: add fields the client should not set (role, isAdmin, price, balance, verified) to create and update requests as your test account. A field that takes effect is the finding.', tools: ['http_fetch'] },
      { id: 'nested-assignment', title: 'Nested object assignment', method: 'http_fetch: add extra fields inside nested objects and arrays. A nested field that takes effect is the finding.', tools: ['http_fetch'] },
      { id: 'read-only-fields', title: 'Read-only field changes', method: 'http_fetch: change id, createdAt, and ownerId on update. A changed read-only field is the finding.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'api-improper-assets',
    name: 'API: Improper inventory management',
    when: 'Any API with multiple versions, old routes, or debug endpoints.',
    checks: [
      { id: 'inventory', title: 'API inventory', method: 'http_fetch + ffuf: enumerate every API version and route (v1, v2, /api, /internal, /debug, old docs). An undocumented version still live is a candidate.', tools: ['http_fetch', 'ffuf'] },
      { id: 'old-version-authz', title: 'Old version authorisation', method: 'http_fetch: test old versions with the same checks as the new one. An old version with weaker auth is the finding.', tools: ['http_fetch'] },
      { id: 'debug-endpoints', title: 'Live debug endpoints', method: 'http_fetch: test /api/debug, /api/test, /api/admin, and /api/internal. A live debug endpoint returning data is the finding.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'api-unsafe-consumption',
    name: 'API: Unsafe consumption of APIs',
    when: 'Any API that calls third-party services with user input (webhooks, imports, embeds).',
    checks: [
      { id: 'third-party-integrations', title: 'SSRF via third-party integrations', method: 'http_fetch: test endpoints that call third-party services with user input (webhooks, imports, oEmbed). An SSRF via the integration is the finding (see ssrf).', tools: ['http_fetch'] },
      { id: 'redirect-chains', title: 'Redirect chains to internal addresses', method: 'http_fetch: give the API a third-party URL that redirects to an internal address. A redirect the API follows into the internal network is the finding.', tools: ['http_fetch'] },
      { id: 'data-validation', title: 'Unvalidated third-party data', method: 'http_fetch: check whether third-party data the API trusts (names, URLs, HTML) is validated. A stored payload from the third party that executes is the finding.', tools: ['http_fetch'] },
    ],
  },
  {
    id: 'broken-function-auth',
    name: 'Broken function level authorisation',
    when: 'Any target with admin or moderator functions (delete user, change role, refund).',
    checks: [
      { id: 'function-enumeration', title: 'Function enumeration', method: 'http_fetch: enumerate admin and moderator functions (delete user, change role, refund) from the UI and JavaScript. List each one with its endpoint.', tools: ['http_fetch'] },
      { id: 'direct-call', title: 'Direct call as a low-privilege user', method: 'http_fetch: call the function endpoint directly (no UI step) as a low-privilege test user. A 200 is the finding.', tools: ['http_fetch'] },
      { id: 'role-parameter', title: 'Role parameter tampering', method: 'http_fetch: change a role parameter in the request (role=user to role=admin). A privilege change is the finding.', tools: ['http_fetch'] },
      { id: 'predictable-admin-paths', title: 'Predictable admin paths', method: 'http_fetch: test /admin, /api/admin, /manage, and /moderate. A path reachable as a low-privilege user is the finding.', tools: ['http_fetch'] },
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
    'MUTATE METHODICALLY: for every request, read the FULL request you sent and the FULL response (status, every header, cookies, body) — http_fetch echoes both. Before each change, state what you expect: "if I change this header to X, the server should …; if I change this parameter to Y, …". Then change ONE thing at a time (a header, the method, a parameter, the auth, the content-type, the encoding) and compare the new response with the baseline. Record each hypothesis → test → outcome with record_hypothesis (confirmed / refuted) or drop_lead with a reason. A single probe proves nothing; a baseline-vs-mutation pair is evidence.',
    ...lines,
    'VERIFICATION (non-negotiable): a candidate is NOT a confirmed bug until it is evidence-verified (verify_finding with bound captured evidenceRefs + the bound retest request + blind {actor, control, marker}: B0SS replays the treatment as the claimed actor and judges it against a code-built control — strip-auth, mutate-id, drop-param or benign-value — where your specific marker must be absent; for access-control/auth-session include differential_test refs for A and unauth/B). Captured evidence + reproduced retest without a passed blind check is only evidence-candidate, and reproduced=true with steps alone is only legacy-verified — neither is confirmed, never present them as confirmed. Anything you could not reproduce is an UNVERIFIED/suspected observation: record it with record_observation and label it unverified in the report — never present it as a bug.',
    'END EVERY HUNT WITH A REPORT: call write_report before hunt_complete (evidence-verified findings with blind-check proof, evidence-candidate and legacy-verified findings labelled not confirmed, plus the unverified observations labelled as such). If the hunt ends without findings, the report still says so: what was tested, what was not found, and what is left.',
  ].join('\n');
}
