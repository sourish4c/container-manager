# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# The syntax directive above must stay on the first line. It names the builder frontend by digest, like the base
# image below: both are dependencies, and OpenSSF Scorecard counts anything pulled by tag as unpinned.
# The base image is pinned by digest so a rebuild cannot silently pick up a new tag. Dependabot updates the
# digest in all three stages together (see the docker entry in .github/dependabot.yml).
FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS web
WORKDIR /w
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS api
WORKDIR /a
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3=3.11.2-1+b1 make=4.3-4.1 g++=4:12.2.0-3 \
 && rm -rf /var/lib/apt/lists/*
COPY api/package.json api/package-lock.json ./
RUN npm ci
COPY api/tsconfig.json ./
COPY api/src ./src
RUN npx tsc -p tsconfig.json && npm prune --omit=dev

FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
ARG CM_COMMIT=dev
ARG CM_BUILD_DATE=
ENV CM_COMMIT=$CM_COMMIT CM_BUILD_DATE=$CM_BUILD_DATE NODE_ENV=production CM_DATA_DIR=/data CM_WEB_DIR=/app/web CM_PORT=3100
WORKDIR /app
# smbclient lets a backup target be an SMB/NAS share without installing anything on managed hosts.
RUN apt-get update && apt-get install -y --no-install-recommends \
      smbclient=2:4.17.12+dfsg-0+deb12u5 tar=1.34+dfsg-1.2+deb12u1 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=api /a/node_modules ./node_modules
COPY --from=api /a/dist ./dist
COPY --from=api /a/package.json ./
COPY LICENSE ./LICENSE
COPY --from=web /w/dist ./web
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 3100
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.CM_PORT||3100)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server.js"]
