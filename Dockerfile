FROM node:24-bookworm-slim
ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/opt/playwright
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /opt/playwright \
    && chown node:node /opt/playwright
COPY package.json package-lock.json ./
RUN npm ci \
    && npx playwright install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/*
COPY tsconfig.json ./
COPY apps ./apps
COPY src ./src
COPY scripts ./scripts
USER node
EXPOSE 4320
CMD ["npm", "run", "serve"]
