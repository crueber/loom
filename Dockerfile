# Single-binary deploy: cgo (mattn/go-sqlite3) needs gcc at build time
# and glibc at runtime, so builder is golang/bookworm and runtime is
# debian-slim (not scratch/alpine). SQLite DB lives in /data.
#
# Base images are pinned to a concrete tag AND its multi-arch index digest
# (audit 14): `golang:1.26-bookworm` / `debian:bookworm-slim` float, so a
# rebuild could silently change the Go patch level or the OS packages. Bump
# the tag and digest together, from the same Docker Hub tag page.
#   golang:1.26.11-bookworm  newest 1.26 patch at pin time (go.mod requires 1.26)
#   debian:12.15-slim        Debian 12 (bookworm) point release 12.15, slim
FROM golang:1.26.11-bookworm@sha256:ea47ee45f1284d60f9cc09cb2c3bb4f508c256b640bd8bb30342ff13d1adcb52 AS build
WORKDIR /src
# Module downloads can go through a cache instead of proxy.golang.org. The default keeps an external
# build (the published tree on GitHub) working unchanged; CI passes the lab's cache as a build arg.
ARG GOPROXY=https://proxy.golang.org
ENV GOPROXY=${GOPROXY}
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=1 go build -trimpath -o /loom ./cmd/loom

FROM debian:12.15-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
# OCI metadata: `source` is what Forgejo uses to attach the published container package to THIS
# repository (the package name was first created by loom-original-repo, and without the label the
# forge keeps the old association).
LABEL org.opencontainers.image.title="Loom" \
      org.opencontainers.image.description="Self-hosted boards for links and notes" \
      org.opencontainers.image.source="https://github.com/crueber/loom" \
      org.opencontainers.image.licenses="MIT"
# OSS-82: the server fetches link icons upstream over TLS, so the
# runtime needs CA certificates (bookworm-slim ships none).
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*
# Unprivileged runtime user (audit 14): fixed numeric uid/gid 10001 so volume
# and bind-mount ownership is predictable; the name keeps logs readable.
# /data is the only writable path (the SQLite DB); a fresh named volume picks
# up this ownership, while an existing root-owned volume or a bind mount must
# be chowned to 10001 first (see README).
RUN groupadd --gid 10001 loom \
  && useradd --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin loom \
  && mkdir -p /data /web \
  && chown 10001:10001 /data
COPY --from=build /loom /loom
COPY --from=build /src/web /web
VOLUME /data
EXPOSE 8080
USER 10001:10001
ENTRYPOINT ["/loom", "--addr", ":8080", "--data", "/data/loom.db", "--web", "/web"]
