<!-- @fileoverview Defines the answer-sheet fields and how the scorecard counts each measure. -->
# Corpus answer-sheet format

One file per repo: `corpus/answers/<id>.json`. A human (or an agent reading the code carefully, by hand) writes down **what is actually true**, and the scorecard compares App Atlas against it.

## manifest.json

```json
{
  "repos": [
    { "id": "example-app", "source": "github", "url": "https://github.com/owner/example-app",
      "sha": "0123456789abcdef0123456789abcdef01234567", "stack": "workers-hono", "scope": null,
      "why": "Hono + Workers + D1 + Better Auth starter; public paths and an ownership question" }
  ]
}
```

- `source`: `github` (cloned at `sha` into a cache folder outside the repo) or `local` (private corpus only: `path` instead of `url`).
- `stack`: `workers-hono` | `vite-supabase` | `nextjs` | `node-api` | `other`.
- `scope`: the `--scope` name to analyze in a monorepo, or null. For an
  unscoped workspace, the runner scores the per-package exports together.
  Files outside those packages remain subject to CLI coverage.

## answers/<id>.json

```json
{
  "id": "example-worker",
  "stack": "workers-hono",
  "scope": "api",
  "labelledBy": "who/which agent",
  "labelledOn": "2026-12-05",
  "complete": true,
  "doors": [
    { "method": "POST", "route": "/api/agent/ask", "truth": "checked", "check": "requireAgent",
      "where": "apps/api/src/index.ts:95", "why": "requireAgent throws HttpError(401) unless the bearer token matches" }
  ],
  "otherDoors": [ { "kind": "schedule", "what": "cron every 5 minutes" } ],
  "stores":   [ { "kind": "d1", "name": "DB", "where": "wrangler.jsonc" } ],
  "services": [ { "name": "Resend", "evidence": "fetch https://api.resend.com/emails (email.ts:23)" } ],
  "env": ["RESEND_API_KEY"],
  "tables": [
    { "name": "tasks", "truth": "signed-in-all-rows", "where": "supabase/migrations/2024..sql:12",
      "why": "policies are USING (true) for select/update/delete to authenticated" }
  ],
  "realProblems": [
    { "question": 2, "kind": "table-rule", "what": "Any signed-in user can read, change and delete every user's tasks", "where": "supabase/migrations/...sql:12" }
  ],
  "notes": "free text"
}
```

### Door `truth` values

- `checked`: something on the path **stops** a caller without valid identity/token before the real work (throws, 401/403, redirect to sign-in). Reading the session without refusing does not count.
- `public-ok`: reachable without sign-in and that's fine: sign-in/up/verify/logout, health, public marketing/docs pages, a signature-verified webhook, an emailed one-time link, harmless demo routes.
- `open-problem`: reachable by someone who shouldn't, and it does something that matters (writes data, reads private data, spends money). Also list it in `realProblems`.

Routes use the **full public path** (including any `basePath`/mount prefix), with parameters written `:name`. `complete: false` means only the listed doors are scored (use it for big apps; label at least 25 doors, chosen to include the risky ones).

For App Router pages, use method `PAGE`. For Next.js server actions, use method
`ACTION` and `path/to/file.ts#function` in `route`, relative to the analyzed scope.
Evidence locations in the answer sheet are relative to the repo. Represent
framework auth mounts by their registered method and catch-all path.
For Supabase Edge Functions, use `ANY /functions/v1/<name>`. The optional
`verifyJwt` field records the deployment setting, with its interpretation in
`why`.

### Table `truth` values (Supabase and other row-level rules)

`owner-only` | `signed-in-all-rows` (any signed-in user can see/change every row) | `public-read` | `public-write` | `no-rls` (RLS off: anyone with the anon key) | `service-only` | `other` (explain in `why`).

### realProblems `question` numbers (the six launch questions)

1. Can strangers reach anything they shouldn't?
2. Can one user see or change another user's data?
3. Does a secret key reach the browser?
4. Can someone run up your bill (a public door calling a paid API)?
5. Do payment and webhook doors verify who is calling?
6. Where does your users' data go? (informational; not a problem by itself)

## Scorecard (scripts/corpus.mjs, `npm run corpus`)

For each repo, run the built CLI (`analyze --no-ai --json`, with `--scope` if set) and match doors by method plus normalized route. Report:

| measure | meaning | gate |
|---|---|---|
| **false red** | tool says `open` (or v0.31's "no auth check"), truth is `checked`/`public-ok` | **must be 0** |
| **false green** | tool says `checked`/`intended-open`, truth is `open-problem` | **must be 0** |
| correct | checked↔checked, intended-open↔public-ok, open↔open-problem | higher is better |
| couldn't tell | tool says `unknown` | track the rate |
| missed doors | in the sheet, not found by the tool | track |
| extra doors | found, not in a `complete: true` sheet | track |
| stores / services / env | recall and precision vs the sheet | track |
| real problems found | realProblems the tool surfaces | target ≥70% later |

The tool's verdict is read from `meta.access.verdict` when it exists (WP2). Otherwise it's derived from v0.31's fields (`meta.guards` with a confidence → checked; `meta.open` / no guards on an auth-relevant door → "no auth check" = red). Write the derivation down in the script.

Private corpus: `APP_ATLAS_PRIVATE_CORPUS=<folder>` adds that folder's `manifest.json` + `answers/` (local paths) to the run. It is never committed.

## How scores are counted

- Exact normalized matches take precedence. A unique same-method suffix match
  counts as **found under a different path**, and its verdict is still scored.
  Wildcards and single-segment parameters are distinct. Ambiguous suffixes remain
  misses. Conflicting verdicts for one normalized door become unknown.
- The unknown rate is over matched labels. An access label can also disagree
  without changing either gate, such as a public sign-in door that Atlas calls
  checked. These disagreements appear in **Other**.
- Stores match by name and kind. A sheet can list `aliases` for alternate names
  of the same store or service. Recall uses all listed items. Precision requires
  a complete inventory. Omit a field or set e.g.
  `"inventoryComplete": { "env": false }` to omit its precision. Aggregate
  percentages pool counts across eligible sheets. A zero denominator yields —.
- Problems can specify `door: { method, route }`, `table`, or `service` for the
  exact subject. Without a door or table key the score uses an exact `where`
  match against the corresponding label or table declaration. Question 1 gets
  credit for a matched open-problem door reported open. Question 4 also requires
  a data-flow edge from the door or its recorded handler to the named service,
  and question 5 requires a recognized
  webhook. Question 2 gets credit for a table-rule problem when Atlas explicitly
  reports row security off for that table. The current export has no comparable
  evidence for broad RLS predicates, cross-user access through an application
  check, or leaked browser secrets. Those problems stay in the denominator.
  Table labels and other entry points supply context for source review.
