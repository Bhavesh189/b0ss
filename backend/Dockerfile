# B0SS server — Node 20+ / Express API + worker.
FROM node:20-alpine

WORKDIR /app

# The Docker CLI lets the api container drive the host daemon for the
# hunt sandbox (run_command): the host socket is mounted by compose.
RUN apk add --no-cache docker-cli

# Install dependencies first (cached unless package files change).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src

ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/data

# The filesystem storage driver needs this to be a persistent volume.
VOLUME ["/data"]

EXPOSE 8080

# The API process runs the worker inline by default (WORKER_MODE=inline).
# For a separate worker, run a second container with `node src/worker.js`
# and WORKER_MODE=separate.
CMD ["node", "src/server.js"]
