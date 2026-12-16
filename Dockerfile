FROM node:22-slim
WORKDIR /app
COPY server.mjs index.html ./
USER node
CMD ["node", "server.mjs"]
