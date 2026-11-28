# Build context: parkspace-backend. The digest is the multi-architecture manifest.
FROM node:22.23.3-alpine3.23@sha256:baf676f7d0e552f3231945c2f979055ca121bce128c152f7a34e6bd1728b1c5a AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
# Optional dependencies include sharp's prebuilt musl binaries. No build secrets.
RUN npm ci --omit=dev --include=optional --ignore-scripts \
    && node -e "require('sharp')({create:{width:1,height:1,channels:3,background:'#ffffff'}}).jpeg().toBuffer().catch(()=>process.exit(1))" \
    && npm cache clean --force

FROM node:22.23.3-alpine3.23@sha256:baf676f7d0e552f3231945c2f979055ca121bce128c152f7a34e6bd1728b1c5a AS runtime
ENV NODE_ENV=production \
    PARKSPACE_BIND=0.0.0.0 \
    PARKSPACE_PORT=8787 \
    PARKSPACE_DATA_DIR=/tmp/parkspace
WORKDIR /app
COPY --from=dependencies --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json cash-and-changes.js financial-report.js payment-history.js smart-parking.js tax-policy.js india.js references.js payouts.js capabilities.js admission.js accounts.js identity.js journey.js pricing.js operations.js observability.js notifications.js fcm.js payments.js persistence.js reset-mail.js recovery-outbox.js security.js support-assistant.js support-topics.js promotions.js community.js arrivals.js server.js admin.html admin.js admin.css public-origin.js ./
USER node:node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.PARKSPACE_PORT||8787)+'/api/ready',{signal:AbortSignal.timeout(3000)}).then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
