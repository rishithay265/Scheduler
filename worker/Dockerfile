# Publishing worker image. The build context is the repository root, because
# the worker shares src/lib with the web app.
#   docker build -f worker/Dockerfile -t scheduler-worker .
#   docker run --env-file .env scheduler-worker

FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src/lib ./src/lib
COPY worker ./worker
RUN npm run worker:build

FROM node:22-slim
ENV NODE_ENV=production
# The worker answers GET /health on this port, for the host's liveness check.
ENV PORT=8080
WORKDIR /app
COPY --from=build /app/dist/worker.cjs ./worker.cjs
USER node
CMD ["node", "worker.cjs"]
