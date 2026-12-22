FROM node:22-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS base
WORKDIR /app

# Install workspace deps once for all stages
COPY package.json package-lock.json ./
COPY backend/package.json backend/package.json
COPY frontend/package.json frontend/package.json
RUN npm ci --ignore-scripts

FROM base AS dev
RUN apt-get update -y && apt-get install -y openssl && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY . .
EXPOSE 3001
CMD ["npm", "run", "dev", "--workspace=backend"]

FROM base AS build
# openssl lets Prisma detect the libssl version of this image; without it the
# "native" target resolves to openssl-1.1.x and the prod image (openssl 3) has
# no matching query engine on arm64.
RUN apt-get update -y && apt-get install -y openssl && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY . .
RUN npm run db:generate --workspace=backend
RUN npm run build --workspace=backend

FROM node:22-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS prod
RUN apt-get update -y && apt-get install -y openssl && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
COPY backend/package.json backend/package.json
COPY frontend/package.json frontend/package.json
# npm's download cache under /root/.npm is removed in the same RUN as the npm
# command that writes it, so it is in no layer (a later rm would only hide it).
RUN npm ci --omit=dev --workspace=backend --ignore-scripts && rm -rf /root/.npm
# Install scripts stay off above (the backend postinstall runs `prisma generate`,
# and the generated client is copied from the build stage below). One package
# needs its script: better-sqlite3, reached through @lannguyensi/evidence-ledger,
# opens its native addon lazily, so without the binding every evidence-ledger
# read fails at runtime and is logged as zero entries. Rebuild only that package:
# prebuild-install downloads the prebuilt binding for this platform; this image
# has no compiler, so a missing prebuild fails the build instead of shipping
# without the binding. The load check proves the binding opens a database.
# The rebuild writes to /root/.npm again (prebuild-install keeps the tarball
# under /root/.npm/_prebuilds), so this RUN removes it too.
RUN npm rebuild better-sqlite3 && rm -rf /root/.npm
RUN cd backend && node -e "const el=require('@lannguyensi/evidence-ledger'); el.getDb(':memory:')"

COPY --from=build /app/backend/dist backend/dist
COPY --from=build /app/backend/prisma backend/prisma
COPY --from=build /app/node_modules/.prisma node_modules/.prisma
COPY --from=build /app/node_modules/@prisma node_modules/@prisma

# Run as the image's unprivileged `node` user (uid 1000). The code and
# node_modules stay root-owned and read-only to it; the process writes only
# under its home (the evidence-ledger database, npm logs) and under
# /app/uploads. Creating the uploads directory here, owned by node, is what
# makes a NEW named volume mounted there writable: Docker copies the image's
# ownership into an empty volume on first mount. An existing volume keeps the
# owner it already has (see docs/ops-backups.md and the CHANGELOG upgrade note).
RUN mkdir -p /app/uploads && chown node:node /app/uploads
USER node

EXPOSE 3001
CMD ["npm", "run", "start", "--workspace=backend"]

