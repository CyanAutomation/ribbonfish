FROM node:26.15.1-bookworm-slim

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    NODE_ENV=production \
    TMPDIR=/tmp

WORKDIR /opt/ribbonfish/workers/capture-node
COPY workers/capture-node/package.json workers/capture-node/package-lock.json ./
RUN npm ci --omit=dev && npx playwright install --with-deps chromium

COPY workers/capture-node/src ./src
COPY workers/device-sync/src/capture-node /opt/ribbonfish/workers/device-sync/src/capture-node
COPY workers/device-sync/src/capture-provider.ts /opt/ribbonfish/workers/device-sync/src/capture-provider.ts
COPY workers/device-sync/src/crypto-primitives.ts /opt/ribbonfish/workers/device-sync/src/crypto-primitives.ts
COPY workers/device-sync/src/device-signature.ts /opt/ribbonfish/workers/device-sync/src/device-signature.ts
RUN chown -R node:node /opt/ribbonfish /ms-playwright

USER 1000:1000
ENTRYPOINT ["node"]
CMD ["src/main.ts"]
