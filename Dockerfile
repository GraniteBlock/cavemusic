FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg python3 python3-pip git curl ca-certificates \
  && pip3 install --no-cache-dir --break-system-packages \
    -U "yt-dlp[default]" "bgutil-ytdlp-pot-provider==2.0.2" \
  && git clone --depth 1 --single-branch --branch 2.0.2 \
    https://github.com/Brainicism/bgutil-ytdlp-pot-provider.git /tmp/bgutil-src \
  && mkdir -p /opt/bgutil \
  && cp -r /tmp/bgutil-src/server/* /opt/bgutil/ \
  && cd /opt/bgutil && npm ci && npx tsc \
  && rm -rf /tmp/bgutil-src /var/lib/apt/lists/* \
  && yt-dlp --version

WORKDIR /app
COPY music-api.js .

EXPOSE 3001
CMD ["node", "music-api.js"]