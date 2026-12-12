# TS6 Roadie music bot (https://github.com/knkwebservices/ts6-roadie), run next to the
# TeamSpeak 6 server on the Lightsail host (deploy/docker-compose.yml).

FROM node:22-bookworm-slim AS build
ARG ROADIE_VERSION=v0.27.0
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN git clone --depth 1 --branch "${ROADIE_VERSION}" https://github.com/knkwebservices/ts6-roadie.git . \
 && npm ci --no-fund --no-audit \
 && npm run build \
 && npm prune --omit=dev

FROM node:22-bookworm-slim
ARG YTDLP_VERSION=2026.12.06
# Security fixes for the base image's packages, then the runtime needs. npm, npx and corepack are
# removed: the bot never uses them, and their bundled packages carry most of the scanner's findings.
RUN apt-get update \
 && apt-get upgrade -y \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl \
 && rm -rf /var/lib/apt/lists/* \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
# yt-dlp lives in a folder the node user owns, so the bot's !ytupdate command can update it.
RUN mkdir -p /opt/yt-dlp \
 && curl -fsSL -o /opt/yt-dlp/yt-dlp "https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}/yt-dlp_linux" \
 && chmod 755 /opt/yt-dlp/yt-dlp \
 && chown -R node:node /opt/yt-dlp

WORKDIR /app
COPY --from=build /src/package.json ./package.json
COPY --from=build /src/dist ./dist
COPY --from=build /src/assets ./assets
COPY --from=build /src/node_modules ./node_modules
COPY config.json /app/default-config.json
COPY entrypoint.sh /app/entrypoint.sh
RUN sed -i 's/\r$//' /app/entrypoint.sh && chmod 755 /app/entrypoint.sh

ENV NODE_ENV=production \
    TSBOT_DATA=/data
USER node
ENTRYPOINT ["/app/entrypoint.sh"]
