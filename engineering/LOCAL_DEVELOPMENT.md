# Local development

## Prerequisites

- Node.js 22.x (see `.node-version`)
- npm (lockfile-based installs)

## Install

```bash
npm ci
```

## Environment

```bash
cp .env.example .env
# Edit APP_ENV=local, APP_BASE_URL, PORT as needed
```

## Run V2 (API + Vite dev server)

```bash
npm run dev
```

- API: `http://127.0.0.1:8787`
- Vite: `http://127.0.0.1:5173` (proxies `/api`, `/healthz`, `/readyz`)

## Run legacy V1 (unchanged)

```bash
# Requires ADMIN_PASSWORD and PUBLIC_PASSWORD
npm run legacy:start
```

## Validate

```bash
npm run format
npm run lint
npm run typecheck
npm run test
npm run build
npm run test:e2e
# or
npm run validate   # format + lint + typecheck + test + build
```

## Production-like local smoke

```bash
npm run build
APP_ENV=local APP_BASE_URL=http://127.0.0.1:8787 NODE_ENV=production PORT=8787 EMAIL_DELIVERY_ENABLED=false npm run start:v2
```

`npm run build:api` bundles the Fastify entry to `dist/v2-server.cjs` (CommonJS) so the root package can keep V1 CommonJS (`server.js`) without `"type": "module"`.

## V1 regression smoke (isolated temp workspace)

```bash
npm run test:v1-regression
```
