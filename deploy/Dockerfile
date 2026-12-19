# deploy/Dockerfile — SPECTRE on any container host (VPS, Fly.io, Railway, Hetzner, home server
# behind a tunnel). Off-PC hosting with a persistent volume for accounts + license keys.
#
# Build + run (from the project root):
#   docker build -f deploy/Dockerfile -t spectre .
#   docker run -d --name spectre -p 4242:4242 -v spectre-data:/var/data \
#     -e SPECTRE_ACCESS=license spectre
# Put TLS in front (Caddy, nginx, Cloudflare Tunnel) and pass SPECTRE_TRUST_PROXY=1 only then —
# otherwise clients could spoof X-Forwarded-For to dodge the per-IP rate limits.

FROM node:22-alpine

ENV NODE_ENV=production \
    SPECTRE_HOST=0.0.0.0 \
    SPECTRE_DATA=/var/data \
    SPECTRE_ACCESS=license

WORKDIR /app

# Dependencies first so a source edit does not re-run npm ci.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server ./server
COPY dashboard ./dashboard

# Drop root: the node image already ships an unprivileged `node` user.
RUN mkdir -p /var/data && chown -R node:node /var/data /app
USER node

VOLUME ["/var/data"]
EXPOSE 4242

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4242/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/index.js"]
