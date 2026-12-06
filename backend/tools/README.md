# B0SS hunter-tools image

The binaries the sandbox (`run_command`) runs, cached in one small image so
a hunt never downloads a tool mid-hunt on the 1 GB VM — plus the headless
Chromium the agent's `browser_open` renders pages with.

## What's inside

| Tool | Version | Source | Use |
| --- | --- | --- | --- |
| httpx | 1.12.0 | projectdiscovery/httpx | probe hosts: status, title, tech, TLS |
| subfinder | 2.17.0 | projectdiscovery/subfinder | subdomain enumeration |
| nuclei | 3.11.1 | projectdiscovery/nuclei | template scans (curated set only) |
| ffuf | 2.3.0 | ffuf/ffuf | content/API discovery (`-rate` capped) |
| katana | 1.9.0 | projectdiscovery/katana | web crawling (headless + non-headless) |
| dalfox | 3.3.0 | hahwul/dalfox | XSS scanning (v3 Rust rewrite — new CLI and new asset names vs v2) |
| chromium | 136.0.7103.113 | Alpine 3.21 package | headless browser for `browser_open` (staged closure under `/opt/chromium`) |

Plus: curated nuclei templates (`/templates`: `http/misconfiguration`,
`http/exposures`, `http/takeovers`, `dns` — pinned to commit
`0790c92c47c4ac7a65cfd5a6211c24b1ba040475` of
projectdiscovery/nuclei-templates) and two small wordlists
(`/usr/share/wordlists/common.txt`, `api.txt`).

## Verification (the rule)

Every binary is downloaded from its project's official GitHub release and
verified against that release's own checksums file before use
(`fetch-tool.sh` — `sha256sum -c` must pass or the build fails). **No tool
is ever installed from an unverified download.** Versions for subfinder and
nuclei were confirmed against the GitHub releases API on 2026-12-04; the
others are pinned to released versions corroborated the same day and are
still verified at build time by their official checksums files — if a pin
ever goes stale the build fails loudly instead of installing something
unexpected.

katana and dalfox, resolved 2026-12-04 (infinity round — they were skipped
in the previous round because 1.8.0 / 2.13.1 had no verifiable checksums):
- katana 1.8.0: the zip existed but no checksums file existed under any
  probed name. **katana 1.9.0 ships `katana-1.9.0-checksums.txt`** —
  verified on the VM (`katana_1.9.0_linux_amd64.zip: OK`,
  sha256 `143281b738bfc745469447930529c085ac84122cf5c94ed25ed54542f1a8f59f`).
- dalfox 2.13.1: the tarball itself 404'd. **dalfox 3.3.0 (v3 Rust
  rewrite) ships a per-asset `.sha256` file** — its `checksum.txt` covers
  only the source archives, so the Dockerfile verifies the musl tarball
  against `dalfox-v3.3.0-linux-x86_64-musl.tar.gz.sha256` — verified on
  the VM (`dalfox-v3.3.0-linux-x86_64-musl.tar.gz: OK`,
  sha256 `26e979d0f681d280fcf5121b7e59396c5c495c161ffddf411e4baec9fae8bcb4`).
  Use the musl tarball on Alpine. Note v3 is a different CLI from v2 —
  playbooks must use v3 flags (`dalfox --help`).

Chromium is installed from Alpine's own package index (`apk add
chromium`, apk signature-verified), not from a download — there is no
checksum file to check, and the package set is pinned by the
`alpine:3.21` base image. Its runtime closure is staged in the builder
(see the `Dockerfile`): the binary dir, the `ldd` library closure, the
ICU data file, the NSS runtime libs, fonts + fontconfig config, and the
GSettings schemas. `ldd` alone is not enough — Chromium dlopens more at
runtime, and each missing piece was found the hard way on the VM:
`libicudata.so` is a 9 KB stub for `/usr/share/icu/<ver>/icudt<ver>l.dat`
(without it: FATAL "failed to create a normalizer: U_FILE_ACCESS_ERROR"),
and NSS dlopens `libsoftokn3` / `libfreebl*` / `libsqlite3` (without them
it cannot open its cert DB).

## Chromium: how browser_open reaches it

The api image does NOT contain Chromium (that would take it from ~300 MB
to ~1 GB). Instead the tools image carries the staged closure at
`/opt/chromium`, and the api container mounts a named volume seeded from
it. Deploy steps (Step 6 — coordinator; the live `.env` and container
are never touched by this step):

```sh
# 1. Seed the volume once from the tools image (re-run after any tools
#    rebuild that changes Chromium):
docker run --rm -v b0ss-chromium:/seed b0ss/hunter-tools:latest \
  sh -c 'cp -r /opt/chromium/. /seed/ && ls /seed'
# 2. In docker-compose.yml, on the api service, add:
#      volumes:
#        - b0ss-chromium:/opt/chromium:ro
#      (plus the named volume at the bottom: b0ss-chromium:)
# 3. In /opt/b0ss/.env, add:
#      BROWSER_EXECUTABLE_PATH=/opt/chromium/chrome.sh
```

`chrome.sh` is the entrypoint Playwright launches: it puts the volume's
libs on the loader path, points ICU (`ICU_DATA`) and fontconfig
(`FONTCONFIG_PATH`) at the volume data, and execs the Chromium binary.
`backend/src/services/browser.js` launches it per use with
`--no-sandbox --disable-dev-shm-usage --disable-gpu --disable-software-rasterizer`
and always closes it in a `finally` (plus a 45 s launch timeout, and a
late launch is closed if the timeout wins the race) — no browser process
lingers. `playwright-core` (^1.65.2) is a dependency of the backend
(`backend/package.json`); it is pure JS, so the api image only grows by
~24 MB (299 MB → 323 MB, measured on the scratch build).

Measured on the Oracle VM (2026-12-04, scratch containers only — the
live api container was never touched):
- `isBrowserAvailable()` → `{"available":true,"package":"playwright-core"}`.
- Real `renderPage` runs: `https://example.com` → ok, status 200,
  title "Example Domain", 917 chars of text; `https://httpbin.org/html`
  → ok, status 200, 3,595 chars. Both inside a scratch api container
  capped at 700 MB (the live cap).
- Peak container memory during a render: ~390 MB of the 700 MB cap
  (sampled) — fits, but a render plus a 512 MB sandbox tool at the same
  moment can push the 1 GB host into swap. The sandbox serialises heavy
  tools through one slot; `browser_open` is not behind that slot yet.
- A render is slow on this host: ~23 s to launch Chromium + ~10 s for
  context/page setup on 1 OCPU (goto itself is ~1 s). Total ~22–44 s
  per page, warm vs cold. The 45 s launch timeout in `browser.js` is
  close to the observed 23 s launch — under load a launch could exceed
  it. Fixed in the infinity round: if the timeout wins the race, the
  launch promise's later resolution closes the browser (no leaked
  Chromium), and `--disable-software-rasterizer` is in the launch args.
- Fonts: the closure ships Open Sans, so rendered text extracts
  correctly (Arabic text came back fine in the example.com test).

## Build

On the Oracle VM, from a scratch copy of `backend/tools` (never from
the live `/opt/b0ss` tree — rebuilding the tools image does not touch
the live api container, but the source of truth stays the worktree):

```sh
docker build -t b0ss/hunter-tools:latest backend/tools
docker run --rm b0ss/hunter-tools:latest httpx -version
docker run --rm b0ss/hunter-tools:latest katana -version
docker run --rm b0ss/hunter-tools:latest dalfox --version
docker run --rm b0ss/hunter-tools:latest /opt/chromium/chrome.sh --version
```

The image is ~1.45 GB (tools ~350 MB + katana 76 MB + dalfox + the ~585 MB
Chromium closure + bash/python3/node ~100 MB; disk on the VM is plentiful).
The sandbox runs it read-only, capped (512 MB / 1 CPU / 128 pids), with
only the hunt workspace mounted — see `src/services/sandbox.js`. The API
container needs the Docker CLI and the host socket for this:
`SANDBOX_DRIVER=docker` in `/opt/b0ss/.env` and
`/var/run/docker.sock:/var/run/docker.sock` on the `api` service. It also
needs `HOST_DATA_DIR=/opt/b0ss/data` in `/opt/b0ss/.env`: the api talks to
the host's Docker daemon, so a sandbox `-v` source is resolved on the host,
and the container path `/data` does not exist there — without it Docker
silently mounts an empty dir and the sandbox sees an empty workspace.

## Adding a tool

1. Add a `fetch-tool.sh` line to the `Dockerfile` with the pinned version
   and the official release's checksums file name. (If a release's
   checksums file covers only some assets, like dalfox v3's, use the
   per-asset `.sha256` file as the sums argument instead.)
2. Add the binary to `SANDBOX_ALLOWED_BINARIES` in
   `src/services/sandbox.js` and to the sanity `RUN` in the `Dockerfile`.
3. Rebuild, confirm the version output, redeploy.

Note: katana and dalfox are in the image now, but they are NOT yet in
`SANDBOX_ALLOWED_BINARIES` (`src/services/sandbox.js` — owned by the
src side). Until that one-line allowlist change lands, the agent cannot
run them via `run_command`; the image already ships them, so no rebuild
is needed when the allowlist lands.
