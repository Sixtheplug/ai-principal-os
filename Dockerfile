# Commodity Linux container build for PrincipalOS (zero proprietary hardware required)
FROM node:22-slim@sha256:4f77a690f2f8946ab16fe1e791a3ac0667ae1c3575c3e4d0d4589e9ed5bfaf3d

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY config ./config
COPY contracts ./contracts
COPY src ./src

RUN useradd --system --uid 10001 --no-create-home principal && chown -R principal:principal /app
USER principal

CMD ["node", "src/deploy-plan.mjs"]
