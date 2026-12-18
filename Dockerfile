FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN npm install -g pnpm@10.6.1
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
COPY apps ./apps
RUN MEDIA_SKIP_SKILL_INSTALL=1 pnpm install --frozen-lockfile --ignore-scripts && pnpm build
RUN pnpm --filter @media-ingest/api deploy --legacy --prod /runtime

# The local speech model (641 MB unpacked), pinned by SHA-256 in the script. A stage of its own
# keeps the download cached across application changes.
FROM node:22-bookworm-slim AS asr-model
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates bzip2 && rm -rf /var/lib/apt/lists/*
COPY scripts/fetch-asr-model.sh /usr/local/bin/fetch-asr-model
RUN fetch-asr-model /opt/asr/parakeet-tdt-0.6b-v3

FROM node:22-bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg python3 python3-pip ca-certificates tini && python3 -m pip install --no-cache-dir --break-system-packages yt-dlp==2026.11.23 yt-dlp-ejs==0.8.0 pycryptodomex==3.24.2 && yt-dlp --version && rm -rf /var/lib/apt/lists/*
RUN npm install -g @openai/codex@0.173.0 @anthropic-ai/claude-code@2.1.309 && codex --version && claude --version
COPY --from=asr-model /opt/asr /opt/asr
WORKDIR /app
COPY --from=build --chown=node:node /runtime ./
RUN mkdir -p /data /auth/codex /auth/claude && chown -R node:node /data /auth
USER node
ENV NODE_ENV=production MEDIA_WORK_ROOT=/data MEDIA_PORT=4000 MEDIA_CODEX_HOME=/auth/codex MEDIA_CLAUDE_HOME=/auth/claude MEDIA_ASR_MODEL_DIR=/opt/asr/parakeet-tdt-0.6b-v3
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD node -e "fetch('http://127.0.0.1:4000/healthz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini","--"]
CMD ["node","dist/main.js"]
