# B0SS hunter-tools image — the binaries the sandbox runs.
#
# Small on purpose (Alpine + six static Go binaries + a curated slice of
# nuclei templates + two small wordlists): the Oracle host has 1 GB RAM and
# the image is pulled/built there, so nothing here may be big.
#
# Every binary is downloaded from its project's OFFICIAL GitHub release and
# verified against that release's own checksums file (fetch-tool.sh);
# the build FAILS if a download or a checksum does not match. No tool is
# ever installed unverified.
#
# Pinned versions (2026-12-04):
#   httpx     1.12.0  projectdiscovery/httpx
#   subfinder 2.17.0  projectdiscovery/subfinder   (confirmed via GitHub API)
#   katana    1.8.0   projectdiscovery/katana
#   nuclei    3.11.1  projectdiscovery/nuclei      (confirmed via GitHub API)
#   ffuf      2.3.0   ffuf/ffuf
#   dalfox    2.13.1  hahwul/dalfox  (Go v2 line: fixes CVE-2026-45087 and
#             friends; v3 is a Rust rewrite with a different CLI — adopt
#             later once its release asset names are verified)
# Nuclei templates are pinned to one commit of projectdiscovery/
# nuclei-templates (SHA below, via git ls-remote 2026-12-04) and only the
# curated, rate-limited dirs are checked out: misconfiguration, exposures,
# takeovers (subdomain takeover) and dns.
#
# Build (on the Oracle VM, from /opt/b0ss):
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
 && /build/fetch-tool.sh projectdiscovery/katana 1.8.0 katana_1.8.0_linux_amd64.zip katana_1.8.0_checksums.txt /build/bin \
 && /build/fetch-tool.sh projectdiscovery/nuclei 3.11.1 nuclei_3.11.1_linux_amd64.zip nuclei_3.11.1_checksums.txt /build/bin \
 && /build/fetch-tool.sh ffuf/ffuf 2.3.0 ffuf_2.3.0_linux_amd64.tar.gz ffuf_2.3.0_checksums.txt /build/bin \
 && /build/fetch-tool.sh hahwul/dalfox 2.13.1 dalfox_2.13.1_linux_amd64.tar.gz dalfox_2.13.1_checksums.txt /build/bin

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

# ---- runtime: binaries + templates + wordlists, nothing else --------------
FROM alpine:3.21
RUN apk add --no-cache ca-certificates
COPY --from=builder /build/bin /usr/local/bin
COPY --from=builder /build/nuclei-templates /templates
COPY --from=builder /build/wordlists /usr/share/wordlists
# Sanity: every tool answers to its version flag (dalfox v2: `dalfox version`).
RUN httpx -version \
 && subfinder -version \
 && katana -version \
 && nuclei -version \
 && ffuf -V \
 && dalfox version \
 && ls /templates/http/misconfiguration >/dev/null \
 && ls /usr/share/wordlists/common.txt >/dev/null
WORKDIR /workspace
ENTRYPOINT []
CMD ["sh"]
