# syntax=docker/dockerfile:1.7
FROM node:22.24.0-alpine3.25@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS node-base

FROM node-base AS dependencies
WORKDIR /opt/mandate
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

# Keep the original OS inventory intact for scanners. Export only the resulting
# filesystem so removed package managers are absent even from lower runtime layers.
FROM node-base AS runtime-files
RUN rm -rf /usr/local/lib/node_modules /usr/local/include/node /opt/yarn-* \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /usr/local/bin/yarn /usr/local/bin/yarnpkg /usr/local/bin/docker-entrypoint.sh \
  && addgroup -g 10001 mandate \
  && adduser -D -u 10001 -G mandate -h /home/mandate -s /sbin/nologin mandate

FROM scratch AS runtime
COPY --from=runtime-files / /
ENV NODE_ENV=production \
    HOME=/home/mandate \
    PATH=/usr/local/bin:/usr/bin:/bin
WORKDIR /opt/mandate
COPY --from=dependencies --chown=10001:10001 /opt/mandate/node_modules ./node_modules
COPY --chown=10001:10001 package.json package-lock.json LICENSE openapi.yaml ./
COPY --chown=10001:10001 src ./src
COPY --chown=10001:10001 assets/mandate-raven.png ./assets/mandate-raven.png
COPY --chown=10001:10001 scripts ./scripts
COPY --chown=10001:10001 migrations ./migrations
COPY --chown=10001:10001 packages ./packages
COPY --chown=10001:10001 deployment ./deployment
COPY --chmod=0555 deployment/container-entrypoint.sh /usr/local/bin/mandate-entrypoint

USER 10001:10001
RUN node deployment/check-runtime.js
EXPOSE 8787 8788 8789
ENTRYPOINT ["/usr/local/bin/mandate-entrypoint"]
CMD ["node", "src/server.js"]
