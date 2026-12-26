# The server without Cloudflare. README.md, "In a container", says how to run it.
#
# dist/index.js in here is the very module a release puts on Cloudflare.

FROM --platform=$BUILDPLATFORM node:24-slim AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run bundle && npm ci --omit=dev

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /build/package.json /build/LICENSE ./
COPY --from=build /build/node_modules ./node_modules
COPY --from=build /build/node ./node
COPY --from=build /build/dist/index.js /build/dist/manifest.json ./dist/
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD wget -qO /dev/null http://127.0.0.1:${PORT:-8080}/v1/server || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "node/main.mjs"]
