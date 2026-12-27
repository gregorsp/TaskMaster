# Stage 1: Web-Build (React PWA)
FROM node:24-bookworm-slim AS web-build
WORKDIR /app
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

# Stage 2: Server-Build (Fastify/TS)
FROM node:24-bookworm-slim AS server-build
WORKDIR /app
# onnxruntime-node lädt auf linux/x64 standardmäßig die CUDA-EP-Bibliotheken
# nach (mehrere hundert MB), die hier niemand braucht: die Transkription läuft
# auf der CPU.
ENV ONNXRUNTIME_NODE_INSTALL=skip
COPY server/package.json server/package-lock.json ./
RUN npm ci
COPY server/ ./
RUN npm run build

# Stage 3: Runtime
# sql.js is pure WASM — no native modules, works on any glibc/musl base image.
# onnxruntime-node (nächtliche Transkription) bringt fertige arm64/amd64-Binaries
# mit, braucht also ebenfalls keine Toolchain.
FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080
ENV DB_PATH=/app/data/taskmaster.db
ENV ONNXRUNTIME_NODE_INSTALL=skip
# ffmpeg ist Systemwerkzeug der Audio-Pipeline (16 kHz Mono, Stille-Entfernung).
# Nur für SAIA-/Sidecar-Transkription nötig; Parakeet bleibt unabhängig davon.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg \
  && rm -rf /var/lib/apt/lists/*
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev
COPY --from=server-build /app/dist ./dist
COPY --from=server-build /app/src/db/migrations ./src/db/migrations
COPY --from=web-build /app/dist ./public
RUN mkdir -p /app/data
EXPOSE 8080
CMD ["node", "dist/index.js"]
