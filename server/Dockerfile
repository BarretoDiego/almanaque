# syntax=docker/dockerfile:1
FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json ./
COPY server/package.json ./server/
COPY web/package.json ./web/
RUN npm ci

COPY server ./server
COPY web ./web
RUN npm --workspace server run build && npm --workspace web run build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV AGENDA_HOST=0.0.0.0
ENV AGENDA_PORT=4550
ENV AGENDA_DATA_DIR=/data

COPY package.json package-lock.json ./
COPY server/package.json ./server/
COPY web/package.json ./web/
RUN npm ci --omit=dev --workspace server

COPY --from=builder /app/server/dist ./server/dist
COPY --from=builder /app/web/dist ./web/dist

RUN mkdir -p /data && chown -R node:node /app /data
USER node
EXPOSE 4550

CMD ["node", "server/dist/index.js"]
