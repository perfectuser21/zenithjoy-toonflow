# syntax=docker/dockerfile:1
FROM oven/bun:1.4.3 AS base

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates ffmpeg fonts-wqy-zenhei \
    && rm -rf /var/lib/apt/lists/*

FROM base AS asr
RUN apt-get update \
    && apt-get install -y --no-install-recommends cmake g++ make \
    && rm -rf /var/lib/apt/lists/*
ADD --checksum=sha256:ec8e33f4c838ed459ad0a23da255c0262f150a6f54839a17e504ddf1495305d5 https://codeload.github.com/ggml-org/whisper.cpp/tar.gz/4979e04f5dcaccb36057e059bbaed8a2f5288315 /tmp/whisper.tar.gz
RUN mkdir -p /tmp/whisper /opt/toonflow-asr \
    && tar -xzf /tmp/whisper.tar.gz -C /tmp/whisper --strip-components=1 \
    && cmake -S /tmp/whisper -B /tmp/whisper-build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF \
    && cmake --build /tmp/whisper-build --target whisper-cli --parallel 2 \
    && cp /tmp/whisper-build/bin/whisper-cli /tmp/whisper/LICENSE /opt/toonflow-asr/
ADD --chmod=0444 --checksum=sha256:ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small-q5_1.bin /opt/toonflow-asr/model.bin

FROM base AS build
COPY . .
RUN bun install --frozen-lockfile
RUN bun run build:server

FROM base AS productiondeps
# 依赖层只读取清单、锁文件和补丁，业务源码变化时复用同一层。
COPY package.json bun.lock ./
COPY patches ./patches
COPY --parents apps/*/package.json packages/*/package.json packages/*/*/package.json ./
RUN --mount=type=cache,target=/root/.bun/install/cache bun install --frozen-lockfile --production --filter '@toonflow/server'

FROM productiondeps
COPY . .
COPY --from=build --chown=bun:bun /app/build /app/build
COPY --from=asr /opt/toonflow-asr /opt/toonflow-asr
RUN ln -s /app/apps/server/node_modules/@xenova /app/build/server/node_modules/@xenova \
    && cd /app/build/server \
    && bun -e 'await import("@xenova/transformers")'
RUN mkdir -p data/workspaces/myProject data/tmp && chown -R bun:bun data

ENV NODE_ENV=production
ENV TOONFLOW_DATA_DIR=/app/data
ENV TOONFLOW_LOCAL_ASR_EXECUTABLE=/opt/toonflow-asr/whisper-cli
ENV TOONFLOW_LOCAL_ASR_MODEL=/opt/toonflow-asr/model.bin

USER bun
EXPOSE 3000

CMD ["bun", "build/server/index.js"]
