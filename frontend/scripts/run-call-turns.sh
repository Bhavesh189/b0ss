#!/bin/sh
# Runs check-call-turns.mjs: builds the frontend against a local e2e API,
# starts the API (mock LLM, in-memory Mongo) and a preview server inside a
# private network namespace, so nothing collides with other local servers.
#   [CHECKS="check-call-turns.mjs check-r6-sweep.mjs"] sh scripts/run-call-turns.sh   (needs: unshare, playwright-core + headless shell)
set -e
cd "$(dirname "$0")/.."
OUT=${OUT:-${TMPDIR:-/tmp}/b0ss-call-e2e}
mkdir -p "$OUT"
VITE_API_BASE_URL=http://localhost:18080/v1 VITE_VOICE_WS_URL=ws://localhost:18080/v1/voice \
  npx vite build --outDir "$OUT/dist" --emptyOutDir >"$OUT/build.log" 2>&1
exec unshare -rn sh -c '
  ip link set lo up
  cd ../backend
  ADMIN_EMAILS=call-e2e-admin@example.com E2E_ADMIN_EMAIL=call-e2e-admin@example.com E2E_PORT=18080 E2E_ORIGIN=http://localhost:4173 \
    node tools/e2e-server.mjs >"'"$OUT"'/api.log" 2>&1 &
  API=$!
  cd ../frontend
  npx vite preview --outDir "'"$OUT"'/dist" --port 4173 --strictPort >"'"$OUT"'/preview.log" 2>&1 &
  WEB=$!
  for i in $(seq 1 60); do grep -q "e2e api on" "'"$OUT"'/api.log" 2>/dev/null && break; sleep 0.5; done
  # Fail fast if the API never came up: without this the checks ran against
  # a dead server and failed (or passed vacuously) for the wrong reason.
  if ! grep -q "e2e api on" "'"$OUT"'/api.log" 2>/dev/null; then
    echo "e2e api did not start in 30 s — last lines of api.log:"
    tail -20 "'"$OUT"'/api.log" 2>/dev/null || true
    kill $WEB 2>/dev/null; kill $API 2>/dev/null; wait 2>/dev/null
    exit 1
  fi
  sleep 1
  for s in ${CHECKS:-check-call-turns.mjs}; do node scripts/$s || CODE=1; done; CODE=${CODE:-0}
  kill $WEB; kill $API; wait 2>/dev/null
  exit $CODE
'
