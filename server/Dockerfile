# syntax=docker/dockerfile:1
FROM node:22-alpine AS web
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json ./server/
COPY web/package.json ./web/
RUN npm ci
COPY web ./web
RUN npm --workspace web run build

FROM golang:1.27-bookworm AS hub
WORKDIR /src
COPY server-go/go.mod server-go/go.sum ./
RUN go mod download
COPY server-go/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/agenda ./cmd/agenda

FROM debian:bookworm-slim
WORKDIR /app
ENV AGENDA_HOST=0.0.0.0 AGENDA_PORT=4550 AGENDA_DATA_DIR=/data AGENDA_WEB_DIST_DIR=/app/web/dist
RUN install -d -o 1000 -g 1000 /data
COPY --from=hub /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=hub /out/agenda /usr/local/bin/agenda
COPY --from=web /app/web/dist ./web/dist
COPY LICENSE THIRD-PARTY-NOTICES.md ./
USER 1000:1000
EXPOSE 4550
CMD ["/usr/local/bin/agenda"]
