FROM golang:1.27.4-bookworm AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/server ./cmd/server

FROM alpine:3.22
RUN apk add --no-cache ca-certificates tzdata sqlite && mkdir -p -m 700 /data && chown 1000:1000 /data
COPY --from=build /out/server /app/server
USER 1000:1000
ENV DATA_DIR=/data
EXPOSE 8085
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8085/backup/healthz || exit 1
ENTRYPOINT ["/app/server"]
