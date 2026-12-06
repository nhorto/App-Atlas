<!-- @fileoverview Records the App Atlas v0.31 corpus result before the Week 1 analyzer changes. -->
# App Atlas v0.31.0 corpus baseline

Measured on 2026-12-05 with the CLI built from `main` at `2b8b442`.
The run covered the 6 pinned public repositories with `--no-ai`.

Nine more public repositories were labelled too, but their sheets record real problems their owners haven't fixed, so they live in a private corpus (run with `APP_ATLAS_PRIVATE_CORPUS`) rather than here. Across all 15 public repositories v0.31 gave 68 false reds and 12 false greens, and surfaced 3 of 25 real problems.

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
| **Total** | 156 | 81 | 15 | 0 | 0 (0.0%) | 21 | 39 | 0 | 2 | 37.5% / 42.9% | 45.5% / 83.3% | 72.7% / 100.0% | 0/0 |

v0.31 fails the false-red gate here: 15 doors read as unprotected that are checked or public on purpose.
The two Next.js Supabase starters label their hosted REST operations explicitly.

R/P means recall and precision. A dash marks an unscored measure or a zero denominator. The unknown rate is calculated over the matched labels.

## Label uncertainties

- KolbySisk’s checkout and billing portal reject absent sessions. The strength of trusting `getSession` for identity in those handlers remains uncertain.
- The Vercel `/signin/:id` registration mixes public sign-in views and a session-restricted password-update branch. The grade describes the public entry.
