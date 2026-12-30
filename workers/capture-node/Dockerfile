FROM node:26.15.1-bookworm-slim

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    NODE_ENV=production \
    TMPDIR=/tmp

WORKDIR /opt/ribbonfish/archerfish-agent
COPY workers/capture-node/package.json workers/capture-node/package-lock.json ./
RUN npm ci --omit=dev && PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT=120000 npx playwright install --with-deps chromium

COPY workers/capture-node/src ./src
COPY workers/capture-node/scripts ./scripts
COPY workers/device-sync/src/capture-node /opt/ribbonfish/device-sync/src/capture-node
COPY workers/device-sync/src/capture-provider.ts /opt/ribbonfish/device-sync/src/capture-provider.ts
COPY workers/device-sync/src/crypto-primitives.ts /opt/ribbonfish/device-sync/src/crypto-primitives.ts
COPY workers/device-sync/src/device-signature.ts /opt/ribbonfish/device-sync/src/device-signature.ts
RUN chown -R node:node /opt/ribbonfish /ms-playwright

USER 1000:1000
ENTRYPOINT ["node"]
CMD ["src/main.ts"]
