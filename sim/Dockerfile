# ParkOptimal demo server. Node 24 runs the TypeScript directly (no build step).
# The only npm dependencies are the AWS SDK clients for voice (Polly + Transcribe).
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=3000
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --chown=node:node src ./src
COPY --chown=node:node data ./data
COPY --chown=node:node rules ./rules
COPY --chown=node:node reports ./reports
USER node
EXPOSE 3000
CMD ["node", "src/agent/server.ts"]
