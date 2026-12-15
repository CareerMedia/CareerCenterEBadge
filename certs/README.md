# TLS trust anchors

## `supabase-prod-ca-2021.crt`

Public **Supabase Root 2021 CA** used to verify hosted Postgres / pooler TLS.

| Property            | Value                                                                                             |
| ------------------- | ------------------------------------------------------------------------------------------------- |
| Subject / Issuer    | `CN=Supabase Root 2021 CA`, `O=Supabase Inc`                                                      |
| SHA-256 fingerprint | `80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA` |
| Official download   | `https://supabase-downloads.s3-ap-southeast-1.amazonaws.com/prod/ssl/prod-ca-2021.crt`            |
| Supabase docs       | Database settings → SSL Configuration → download server root certificate                          |

This file is **not a secret**. The same PEM is embedded in
`apps/api/src/infra/supabase/supabase-root-ca.ts` so the bundled API verifies TLS
without depending on cwd. Runtime fingerprint checks reject a mismatched CA file.

### Optional: `NODE_EXTRA_CA_CERTS`

For tools that cannot pass a custom `ca` to `pg`, set before process start:

```bash
export NODE_EXTRA_CA_CERTS="$(pwd)/certs/supabase-prod-ca-2021.crt"
```

Do **not** set `NODE_TLS_REJECT_UNAUTHORIZED=0`. Do **not** set
`DATABASE_SSL_REJECT_UNAUTHORIZED=false` on staging or production.
