# Settings applier sidecar. Build from the repository root so the schema is included:
#   docker build -f applier/Dockerfile .
FROM node:22-alpine
WORKDIR /app/applier
COPY applier/package.json applier/package-lock.json ./
# Security fixes for the base image's packages. npm, npx and corepack are removed after the install:
# the applier never uses them, and their bundled packages carry most of the scanner's findings.
RUN apk upgrade --no-cache \
 && npm ci --omit=dev \
 && npm cache clean --force \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /root/.npm
COPY applier/src ./src
COPY config/teamspeak/server-settings.schema.json /app/config/teamspeak/server-settings.schema.json
# State kept between deploys (a Docker volume). A new volume copies this folder's owner.
RUN mkdir /state && chown node:node /state
USER node
ENTRYPOINT ["node", "src/apply.mjs"]
