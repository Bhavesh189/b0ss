# B0SS hunter-tools image — the binaries the sandbox runs, plus the
# headless Chromium the agent's browser_open renders pages with.
#
# Small on purpose for the tools themselves (Alpine + static Go/Rust
# binaries + a curated slice of nuclei templates + two small wordlists),
# but the Chromium runtime closure is big (~585 MB: the 224 MB binary,
# its 300 MB shared-library closure, the ICU data file, NSS runtime libs
# and fonts). It lives here — NOT in the api image, which stays ~300 MB —
# and reaches the api container through the b0ss-chromium volume, seeded
# from this image at deploy time (see README.md). The Oracle host has
# 1 GB RAM and the image is built there, so nothing here may run at
# deploy time except the tools themselves; the browser is launched
# per-use by the api and closed after every render.
#
# Every binary is downloaded from its project's OFFICIAL GitHub release and
# verified against that release's own checksums file (fetch-tool.sh);
# the build FAILS if a download or a checksum does not match. No tool is
# ever installed unverified. Chromium comes from Alpine's own package
# index (apk signature-verified) and its runtime closure is staged in the
# builder so the runtime image carries only what chrome needs to load.
#
# Pinned versions (2026-12-04, infinity round):
#   httpx     1.12.0  projectdiscovery/httpx
#   subfinder 2.17.0  projectdiscovery/subfinder   (confirmed via GitHub API)
#   nuclei    3.11.1  projectdiscovery/nuclei      (confirmed via GitHub API)
#   ffuf      2.3.0   ffuf/ffuf
#   katana    1.9.0   projectdiscovery/katana      (1.8.0 had no checksums
#                                                    file; 1.9.0 ships
#                                                    katana-1.9.0-checksums.txt)
#   dalfox    3.3.0   hahwul/dalfox (v3 Rust rewrite, new CLI + asset
#                                                    names; 2.13.1's tarball
#                                                    404'd. v3.3.0's
#                                                    checksum.txt covers only
#                                                    the source archives, so
#                                                    the per-asset .sha256
#                                                    file verifies the musl
#                                                    tarball.)
#   chromium  136.0.7103.113 (Alpine 3.21 package; staged as a runtime
#                                                    closure under
#                                                    /opt/chromium — see below)
# Nuclei templates are pinned to one commit of projectdiscovery/
# nuclei-templates (SHA below, via git ls-remote 2026-12-04) and only the
# curated, rate-limited dirs are checked out: misconfiguration, exposures,
# takeovers (subdomain takeover) and dns.
#
# Build (on the Oracle VM, from a scratch copy of backend/tools — never
# from the live /opt/b0ss tree):
#   docker build -t b0ss/hunter-tools:latest backend/tools
# Run a tool the way the sandbox does (read-only, capped, workspace only):
#   docker run --rm --network none --memory 512m --cpus 1 --read-only \
#     --cap-drop ALL b0ss/hunter-tools:latest httpx -version

# ---- builder: fetch + verify + unpack -------------------------------------
FROM alpine:3.21 AS builder
RUN apk add --no-cache ca-certificates wget unzip git tar
WORKDIR /build
COPY fetch-tool.sh /build/fetch-tool.sh
RUN chmod +x /build/fetch-tool.sh
RUN mkdir -p /build/bin \
 && /build/fetch-tool.sh projectdiscovery/httpx 1.12.0 httpx_1.12.0_linux_amd64.zip httpx_1.12.0_checksums.txt /build/bin \
 && /build/fetch-tool.sh projectdiscovery/subfinder 2.17.0 subfinder_2.17.0_linux_amd64.zip subfinder_2.17.0_checksums.txt /build/bin \
 && /build/fetch-tool.sh projectdiscovery/nuclei 3.11.1 nuclei_3.11.1_linux_amd64.zip nuclei_3.11.1_checksums.txt /build/bin \
 && /build/fetch-tool.sh ffuf/ffuf 2.3.0 ffuf_2.3.0_linux_amd64.tar.gz ffuf_2.3.0_checksums.txt /build/bin \
 && /build/fetch-tool.sh projectdiscovery/katana 1.9.0 katana_1.9.0_linux_amd64.zip katana-1.9.0-checksums.txt /build/bin \
 && /build/fetch-tool.sh hahwul/dalfox 3.3.0 dalfox-v3.3.0-linux-x86_64-musl.tar.gz dalfox-v3.3.0-linux-x86_64-musl.tar.gz.sha256 /build/bin

# Nuclei templates at one pinned commit, curated dirs only (blob-filtered
# sparse clone downloads just those paths; the full history is fetched so
# the pinned SHA is always check-out-able). If the SHA ever stops existing,
# this fails.
ARG NUCLEI_TEMPLATES_SHA=0790c92c47c4ac7a65cfd5a6211c24b1ba040475
RUN git clone --filter=blob:none --sparse --no-checkout \
      https://github.com/projectdiscovery/nuclei-templates.git /build/nuclei-templates \
 && cd /build/nuclei-templates \
 && git sparse-checkout set http/misconfiguration http/exposures http/takeovers dns \
 && git checkout "${NUCLEI_TEMPLATES_SHA}" \
 && rm -rf .git

COPY wordlists /build/wordlists

# ---- Chromium runtime closure (for browser_open) ---------------------------
# Alpine's chromium package + every file chrome needs at runtime, staged
# under /build/chromium. ldd alone is NOT enough: Chromium dlopens more
# libraries and reads data files at runtime, and each missing one was
# found the hard way (verified on the Oracle VM, 2026-12-04):
#   - libicudata.so is a 9 KB stub: the real ICU data is the FILE
#     /usr/share/icu/<ver>/icudt<ver>l.dat. Without it Chromium dies at
#     startup: FATAL "failed to create a normalizer: U_FILE_ACCESS_ERROR".
#   - NSS dlopens libsoftokn3 / libfreebl* / libsqlite3 / libplc4 /
#     libplds4 (cert DB). Without them: "Error initializing NSS ...
#     libsoftokn3.so: No such file or directory" + segfault.
#   - fontconfig needs /etc/fonts + /usr/share/fonts (else "Fontconfig
#     error: Cannot load default config file" and no glyphs).
#   - glib needs its GSettings schemas (else GLib-GIO-CRITICAL).
# The wrapper (chrome.sh) points the loader, ICU and fontconfig at the
# volume paths; the api container mounts the seeded volume read-only at
# /opt/chromium and Playwright launches chrome.sh (BROWSER_EXECUTABLE_PATH).
# Layout in the image (copied to the volume verbatim by the seed step):
#   /opt/chromium/chrome.sh     entrypoint (sets env, execs chrome)
#   /opt/chromium/chromium/     the binary dir (/usr/lib/chromium)
#   /opt/chromium/lib/          ldd closure + NSS runtime libs
#   /opt/chromium/icu/          ICU data file(s)
#   /opt/chromium/fonts/        Open Sans fonts
#   /opt/chromium/etc-fonts/    fontconfig config (paths rewritten)
#   /opt/chromium/schemas/      GSettings schemas
RUN apk add --no-cache chromium \
 && mkdir -p /build/chromium/lib \
 && cp -r /usr/lib/chromium /build/chromium/chromium \
 && for f in $(ldd /usr/lib/chromium/chrome | awk '/=>/ {print $3} /^\// {print $1}'); do cp -L "$f" /build/chromium/lib/ 2>/dev/null || true; done \
 && cp -L /usr/lib/libnssckbi.so* /build/chromium/lib/ 2>/dev/null || true \
 && for p in libsoftokn3.so libfreebl3.so libfreeblpriv3.so libsqlite3.so libplc4.so libplds4.so; do cp -L /usr/lib/${p}* /build/chromium/lib/ 2>/dev/null || true; done \
 && cp -r /usr/share/icu /build/chromium/icu \
 && cp -r /usr/share/fonts /build/chromium/fonts \
 && cp -rL /etc/fonts /build/chromium/etc-fonts \
 && sed -i 's|/usr/share/fonts|/opt/chromium/fonts|g' /build/chromium/etc-fonts/fonts.conf /build/chromium/etc-fonts/conf.d/*.conf \
 && cp -r /usr/share/glib-2.0/schemas /build/chromium/schemas \
 && printf '%s\n' '#!/bin/sh' '# B0SS browser entrypoint — Playwright executablePath (BROWSER_EXECUTABLE_PATH).' '# Chromium + its libs/data live in the b0ss-chromium volume at /opt/chromium.' 'export LD_LIBRARY_PATH="/opt/chromium/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"' 'ICU_DAT="$(find /opt/chromium/icu -name '"'"'icudt*.dat'"'"' -print -quit 2>/dev/null)"' '[ -n "$ICU_DAT" ] && export ICU_DATA="${ICU_DAT%/*}"' 'export FONTCONFIG_PATH=/opt/chromium/etc-fonts' 'export GSETTINGS_SCHEMA_DIR=/opt/chromium/schemas' 'exec /opt/chromium/chromium/chrome "$@"' > /build/chromium/chrome.sh \
 && chmod +x /build/chromium/chrome.sh

# ---- runtime: binaries + templates + wordlists + chromium, nothing else ---
# Script interpreters for the agent's own scripts (human-hunter round):
# bash, python3 and node (Alpine packages, ~100 MB together; node ships
# without npm — plain `node script.js` only). The sandbox still runs one
# heavy process at a time under the same scope gate; interpreters only ever
# execute a verified workspace script path (see sandbox.js).
FROM alpine:3.21
RUN apk add --no-cache ca-certificates bash python3 nodejs
COPY --from=builder /build/bin /usr/local/bin
COPY --from=builder /build/nuclei-templates /templates
COPY --from=builder /build/wordlists /usr/share/wordlists
COPY --from=builder /build/chromium /opt/chromium
# Sanity: every tool answers to its version flag, and the staged Chromium
# starts (through the same wrapper the api container will use).
RUN httpx -version \
 && subfinder -version \
 && nuclei -version \
 && ffuf -V \
 && katana -version \
 && dalfox --version \
 && bash --version \
 && python3 --version \
 && node --version \
 && /opt/chromium/chrome.sh --version \
 && test -x /opt/chromium/chrome.sh \
 && ls /templates/http/misconfiguration >/dev/null \
 && ls /usr/share/wordlists/common.txt >/dev/null
WORKDIR /workspace
ENTRYPOINT []
CMD ["sh"]
