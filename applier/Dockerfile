# Settings applier sidecar. Build from the repository root so the schema is included:
#   docker build -f applier/Dockerfile .
FROM node:22-alpine
WORKDIR /app/applier
COPY applier/package.json applier/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY applier/src ./src
COPY config/teamspeak/server-settings.schema.json /app/config/teamspeak/server-settings.schema.json
USER node
ENTRYPOINT ["node", "src/apply.mjs"]
