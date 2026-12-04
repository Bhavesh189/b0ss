# B0SS hunter-tools image

The binaries the sandbox (`run_command`) runs, cached in one small image so
a hunt never downloads a tool mid-hunt on the 1 GB VM.

## What's inside

| Tool | Version | Source | Use |
| --- | --- | --- | --- |
| httpx | 1.12.0 | projectdiscovery/httpx | probe hosts: status, title, tech, TLS |
| subfinder | 2.17.0 | projectdiscovery/subfinder | subdomain enumeration |
| katana | 1.8.0 | projectdiscovery/katana | crawl endpoints + JS files |
| nuclei | 3.11.1 | projectdiscovery/nuclei | template scans (curated set only) |
| ffuf | 2.3.0 | ffuf/ffuf | content/API discovery (`-rate` capped) |
| dalfox | 2.13.1 | hahwul/dalfox (Go v2) | XSS parameter scan |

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

Skipped, deliberately: dalfox v3 (Rust rewrite, different CLI — adopt once
its release asset names are verified); the full nuclei-templates repo (only
the curated dirs ship, to keep the image small and the scan rate-limited).

## Build

On the Oracle VM, from `/opt/b0ss` (after the backend tree is deployed):

```sh
docker build -t b0ss/hunter-tools:latest backend/tools
docker run --rm b0ss/hunter-tools:latest httpx -version
```

The image is ~150–250 MB. The sandbox runs it read-only, capped
(512 MB / 1 CPU / 128 pids), with only the hunt workspace mounted — see
`src/services/sandbox.js`. The API container needs the Docker CLI and the
host socket for this: `SANDBOX_DRIVER=docker` in `/opt/b0ss/.env` and
`/var/run/docker.sock:/var/run/docker.sock` on the `api` service.

## Adding a tool

1. Add a `fetch-tool.sh` line to the `Dockerfile` with the pinned version
   and the official release's checksums file name.
2. Add the binary to `SANDBOX_ALLOWED_BINARIES` in
   `src/services/sandbox.js` and to the sanity `RUN` in the `Dockerfile`.
3. Rebuild, confirm the version output, redeploy.
