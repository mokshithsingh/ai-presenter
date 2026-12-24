FROM node:24-alpine AS pages
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY client/package.json client/
RUN npm ci
COPY client client
RUN npm run build

FROM node:24-alpine AS server
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY client/package.json client/
RUN npm ci --omit=dev --workspace server
COPY server/src server/src
COPY server/migrations server/migrations
COPY --from=pages /app/client/dist client/dist
# COPY keeps the permissions the files have on the computer that builds this, where they may be
# readable by one person only. The server runs as an ordinary user, so everybody may read them here.
RUN chmod -R a+rX /app

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=server /app ./
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=2s \
  CMD wget -q -O /dev/null http://127.0.0.1:3000/api/health
CMD ["node", "server/src/index.js"]
