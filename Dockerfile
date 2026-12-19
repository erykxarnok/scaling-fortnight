# ---- Build stage: compile TypeScript with dev dependencies ----
FROM apify/actor-node:22 AS builder

# Print versions of key packages for easier debugging of builds.
RUN npm ls @crawlee/core @crawlee/cheerio apify || true

COPY --chown=myuser:myuser package*.json ./
RUN npm ci --include=dev --audit=false --fund=false

COPY --chown=myuser:myuser . ./
RUN npm run build

# ---- Runtime stage: production dependencies + compiled JS only ----
FROM apify/actor-node:22

COPY --chown=myuser:myuser package*.json ./
RUN npm --quiet set progress=false \
    && npm ci --omit=dev --omit=optional --audit=false --fund=false \
    && echo "Installed NPM packages:" \
    && (npm list --omit=dev --all || true) \
    && echo "Node.js version:" && node --version \
    && echo "NPM version:" && npm --version \
    && rm -rf ~/.npm

COPY --from=builder --chown=myuser:myuser /usr/src/app/dist ./dist
COPY --chown=myuser:myuser .actor ./.actor
COPY --chown=myuser:myuser README.md ./

CMD ["npm", "run", "start:prod", "--silent"]
