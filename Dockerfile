FROM --platform=$BUILDPLATFORM node:24-alpine AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY index.html service-worker.js tsconfig*.json vite.config.ts ./
COPY public ./public
COPY src ./src
RUN npm run build:server && test -f dist/speaker.html
RUN mkdir runtime

FROM node:24-alpine
WORKDIR /app
LABEL org.opencontainers.image.source="https://github.com/nanosize/music-chime-oss" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.description="Music Chime with multi-speaker synchronization"
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 \
    SPEAKER_SYNC_ENABLED=true SPEAKER_SYNC_RELAY=true SPEAKER_SYNC_DOCKER_LOCALHOST=true
# ws is the only runtime dependency of the Node server and uses pure JS.
COPY --from=build /build/node_modules/ws ./node_modules/ws
COPY --from=build /build/dist ./dist
COPY --from=build --chown=node:node /build/runtime ./runtime
COPY server.mjs LICENSE ./
COPY server ./server
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "const tls=!!process.env.TLS_CERT_FILE;require(tls?'https':'http').get({hostname:'127.0.0.1',port:process.env.PORT,path:'/api/health',rejectUnauthorized:false},r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"
CMD ["node", "server.mjs"]
