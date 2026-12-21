# Dependency security audit (Phase 1.2)

Executed under Node.js **v22.24.0** / npm **10.9.9** after clean `npm ci`.

Commands:

- `npm audit`
- `npm audit --omit=dev`
- `npm audit --json` / `npm audit --omit=dev --json`
- `npm outdated`
- `npm ls` / `npm explain` for affected chains

No `npm audit fix --force`, overrides, or advisory suppressions were applied.

## Summary

| Scope               | Before (Phase 1.1)                 | After (Phase 1.2) |
| ------------------- | ---------------------------------- | ----------------- |
| Full tree           | 8 (3 moderate, 3 high, 2 critical) | **0**             |
| Production omit=dev | 5 (2 moderate, 3 high)             | **0**             |

## Remediation applied

| Package                     | Previous | New     | Notes                                                                                       |
| --------------------------- | -------- | ------- | ------------------------------------------------------------------------------------------- |
| `zod`                       | 3.25.76  | 4.6.7   | Resolves GHSA-mrhx-c7xc-m3w5; env schema migrated to Zod 4 `z.url()`                        |
| `@fastify/static`           | 8.3.0    | 11.0.0  | Resolves GHSA-x428-ghpx-8j92, GHSA-8pvw-jcv7-9cmj, GHSA-83w8-p2f5-377r, GHSA-pr96-94w5-mx2h |
| `glob` (transitive)         | 11.1.0   | 14.0.9  | Pulled by `@fastify/static@11`; resolves GHSA-3g3m-2fjr-6pw4, GHSA-c6wh-w8c3-cv3g           |
| `minimatch` (via glob)      | 10.2.6   | 11.0.13 | Outside vulnerable 7.0.0–11.0.7 range for the prior chain                                   |
| `vitest`                    | 3.2.7    | 5.1.2   | Requires Node ≥22.12 (satisfied by 22.24.0) and Vite ≥6.4                                   |
| `@vitest/mocker`            | 3.2.7    | 5.1.2   | Resolves GHSA-82fw-gwwq-j7x9, GHSA-qxg6-89mg-rqv8                                           |
| `tinypool`                  | 1.1.1    | removed | Vitest 5 no longer depends on tinypool; closes GHSA-5gmw-xhrv-c9v3, GHSA-85c8-ppgw-ccpr     |
| `@testing-library/jest-dom` | 6.9.1    | 8.0.0   | Required for Vitest 5 TypeScript matcher augmentation                                       |
| `nodemailer`                | 6.10.1   | 10.6.7  | V1 SMTP helper; API-compatible `createTransport`/`sendMail` usage                           |
| `vite` (range)              | ^6.1.0   | ^6.4.0  | Satisfies Vitest 5 peer dependency                                                          |

Unchanged (already current / not advisory-driving): `fastify@5.12.10`, `@fastify/helmet@13.2.1`.

## Code compatibility changes

- `shared/src/env.ts`: Zod 4 preferred URL validators (`z.url()`, `z.union([z.url(), z.literal('')])`).
- `apps/api/src/app.ts`: explicit `dotfiles: 'ignore'` for `@fastify/static@11`.
- `apps/web/tsconfig.json`: include `vitest.setup.ts` and drop Jest-oriented jest-dom types entry so Vitest 5 matcher types resolve.

## Legacy Nodemailer notes

- Origin: **V1** (`lib/brevo-mailer.js`); V2 does not import nodemailer.
- Upgrade to `10.6.7` applied without V1 source changes; isolated V1 regression smoke passed.
- Live SMTP delivery was **not** exercised (no emails sent). Remaining owner follow-up: optional Brevo SMTP send smoke in a controlled non-production setting when authorized.
- Prior advisories closed by this upgrade include (non-exhaustive): GHSA-mm7p-fcc7-pg87, GHSA-c7w3-x93f-qmm8, GHSA-vvjj-xcjg-gr5g, GHSA-268h-hp4c-crq3, GHSA-wqvq-jvpq-h66f, GHSA-rcmh-qjqh-p98v, GHSA-p6gq-j5cr-w38f, GHSA-8m3c-c648-2xjj, GHSA-wmmp-3585-3rmp, GHSA-2x7j-588g-ccc2, GHSA-cc9r-2j5m-2m83, GHSA-6vj9-mwq6-2f5v, GHSA-8vvx-rff5-p5rq, GHSA-v53p-9fqp-m79j, GHSA-r7g4-qg5f-qqm2, GHSA-39m8-27wv-hr27, GHSA-8c8m-p3m8-cjg8, GHSA-m943-m63m-w62w, GHSA-85x2-q946-cp5h, GHSA-4ffr-jq9g-5ffx, GHSA-g73g-hqqh-jr95, GHSA-4g23-2xm8-66gc.

## Phase 5 final review update

A new advisory appeared during the Phase 5 final review: GHSA-wp8c-jm64-5g84 in `parse5`, reached only through the dev dependency `jsdom@26` used by web component tests (2 high in the full tree; the production audit was already 0).

| Package       | Previous | New     | Notes                                                           |
| ------------- | -------- | ------- | --------------------------------------------------------------- |
| `jsdom` (dev) | ^26.0.0  | ^31.3.0 | Pulls a patched `parse5`; no test or source changes were needed |

After the upgrade, `npm ci`, the full unit suite, build, and end-to-end tests passed under Node 22.24.0.

## Remaining advisories

**None.** `npm audit` and `npm audit --omit=dev` both report `found 0 vulnerabilities`.

## Policy

Prefer upgrading direct dependencies to supported versions that clear transitive advisories. Major upgrades are allowed when compatible with Node.js 22 and validated by the full suite. Do not use `--force`, suppressions, or unsafe overrides.
