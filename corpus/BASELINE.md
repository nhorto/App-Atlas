<!-- @fileoverview Records the App Atlas v0.31 corpus result before the Week 1 analyzer changes. -->
# App Atlas v0.31.0 corpus baseline

Measured on 2026-12-05 with the CLI built from `main` at `2b8b442`.
The run covered all 15 pinned public repositories with `--no-ai`.

```sh
npm run build
npm run --silent corpus -- --json
```

| Repo | Labels | Correct | False red | False green | Couldn't tell | Other | Missed | Different path | Extra | Stores R/P | Services R/P | Env R/P | Problems |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| svelteflare | 4 | 0 | 0 | 0 | 0 (—) | 0 | 4 | 0 | 0 | 0.0% / 0.0% | 33.3% / 100.0% | 0.0% / — | 0/0 |
| flare-idp | 35 | 0 | 5 | 0 | 0 (0.0%) | 0 | 30 | 0 | — | 0.0% / — | 0.0% / — | 0.0% / — | 0/0 |
| kolby-next-supabase-stripe | 32 | 25 | 0 | 0 | 0 (0.0%) | 7 | 0 | 0 | 0 | 100.0% / 100.0% | 50.0% / 50.0% | 100.0% / 100.0% | 0/0 |
| vercel-nextjs-subscription-payments | 38 | 30 | 4 | 0 | 0 (0.0%) | 4 | 0 | 0 | 0 | 100.0% / 100.0% | 50.0% / 100.0% | 100.0% / 100.0% | 0/0 |
| next-saas-stripe-starter | 33 | 16 | 3 | 0 | 0 (0.0%) | 10 | 4 | 0 | 0 | 100.0% / 50.0% | 66.7% / 100.0% | 100.0% / 100.0% | 0/0 |
| kitchen-order-tracker | 14 | 10 | 3 | 0 | 0 (0.0%) | 0 | 1 | 0 | 2 | 0.0% / 0.0% | — / — | 100.0% / 100.0% | 0/0 |
| **Total** | 311 | 153 | 68 | 12 | 0 (0.0%) | 23 | 55 | 23 | 88 | 45.5% / 45.5% | 20.6% / 46.7% | 67.2% / 92.0% | 3/25 |

The two Next.js Supabase starters label their hosted REST operations explicitly. The WP1b sheets record those policies under tables, so their extra-door counts include generated PostgREST routes outside the listed doors.

R/P means recall and precision. A dash marks an unscored measure or a zero denominator. The unknown rate is calculated over the matched labels.

## Label uncertainties

- KolbySisk’s checkout and billing portal reject absent sessions. The strength of trusting `getSession` for identity in those handlers remains uncertain.
- The Vercel `/signin/:id` registration mixes public sign-in views and a session-restricted password-update branch. The grade describes the public entry.
