# ParkOptimal demo server. No npm install needed: Node 24 runs the TypeScript directly.
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=3000
COPY --chown=node:node src ./src
COPY --chown=node:node data ./data
COPY --chown=node:node rules ./rules
COPY --chown=node:node reports ./reports
COPY --chown=node:node package.json ./
USER node
EXPOSE 3000
CMD ["node", "src/agent/server.ts"]
