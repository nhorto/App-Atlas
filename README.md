<!-- @fileoverview Helps people run their first App Atlas check and follow up on what it finds. -->

# App Atlas

Check the TypeScript web app your coding agent built before you let people in.
App Atlas reads your code and shows what it found, where it found it, and what
you can ask your agent to fix.

- **Cloudflare Workers + Hono**, including code that uses D1 and Workers AI.
- **Supabase apps**, including the kind built with Lovable or Bolt.
- **Next.js**, including pages and actions that should check who is signed in.

## The 30-second check

From a terminal in your app's folder, run this with Node.js 22.13 or later.

```sh
npx @app-atlas/cli check
```

The report leads with up to five problems. Each one comes with a receipt
you can open in your editor and a prompt you can give your coding agent.
This output comes from the [synthetic community board demo](examples/demo-app).

<!-- demo-report:start -->
```text
App Atlas check · community-board · 5e7e580

2 problems to look at

Look at this

   1  POST /api/announcements  (strangers)
      Anyone can send POST /api/announcements and it will write to the database. App Atlas followed
      the code from src/worker.ts:15 to src/worker.ts:17 and nothing stops them.
      src/worker.ts:15  app.post('/api/announcements', …)
      src/worker.ts:17  c.env.DB.prepare('INSERT INTO announcements (message) VALUES (?)')
      Fix prompt: npx @app-atlas/cli check --prompt 1

   2  POST /api/summarize  (your bill, strangers)
      Anyone can send POST /api/summarize and it will call Workers AI. App Atlas followed the code
      from src/worker.ts:21 to src/worker.ts:23 and nothing stops them.
      src/worker.ts:21  app.post('/api/summarize', …)
      src/worker.ts:23  c.env.AI.run('@cf/facebook/bart-large-cnn', { input_text: text })
      Fix prompt: npx @app-atlas/cli check --prompt 2

The six questions
  ✗  1. Can strangers get in where they shouldn’t? 2 places a stranger can get in (1 is also under
     question 4).
  ✓  2. Can one user see or change another user’s data? Nothing found that lets one user reach
     another’s data.
  ✓  3. Does a secret key reach the browser or the repo? No secret keys found in browser code or
     committed files.
  ✗  4. Can someone run up your bill? 1 door anyone can use to spend your money.
  –  5. Do payment and webhook doors check who is calling? App Atlas found no webhooks.
  ·  6. Where does your users’ data go? 2 places: DB, Workers AI.

  Paste a fix into your agent: npx @app-atlas/cli check --prompt <n>
  Meant to be like that? npx @app-atlas/cli intend <n> --reason "why"
```
<!-- demo-report:end -->

To get the fix prompt for the first item, run
`npx @app-atlas/cli check --prompt 1`. To see what changed since the commit
before your work, run `npx @app-atlas/cli check --since <git-ref>`. If an
answer is wrong, `npx @app-atlas/cli check --wrong <n>` drafts an issue about
it without any of your code, and shows you the text before anything is sent.

The report always asks the same six questions. As you follow a way into the
app, look for these answers.

- **Checked** means App Atlas found the code that refuses a caller before
  the work happens.
- **Open on purpose** means the code or your recorded intent explains why a
  way in is public. A health page is one common example.
- **Couldn't tell** means App Atlas couldn't follow the code far enough
  or couldn't tell who should be allowed in.

When the code shows that anyone can make it do something that matters,
like changing stored data or calling a paid service, the report shows the
problem and the lines behind it.

## See it in the browser

```sh
npx @app-atlas/cli check --open
```

- **Report** opens first. See the six answers and use **Copy fix prompt**,
  **This is intended**, or **Show me** on a finding. **Wrong answer?** shows
  the same issue draft as `check --wrong`, before anything leaves your machine.
- **Tables** (for apps with Supabase migrations) shows who can read, add,
  change and delete each table's rows, from the row rules App Atlas found in
  `supabase/migrations`. `npx @app-atlas/cli check --tables` prints the same grid.
- **Map** groups ways into the app by who can use them. **Show me** takes you
  from a receipt to the code path behind it.
- **Changes** shows what moved between runs, so you can revisit the parts
  your agent changed.

## Ask your agent to run an atlas check

Install the project skill from your app's folder.

```sh
npx @app-atlas/cli init --skill
```

Then ask Claude Code or Codex to **run an atlas check**. You can also type
`/atlas` in Claude Code or mention `$atlas` in Codex. The agent gives you the
headline and the receipts, asks which problems you want fixed, and checks
again after approved fixes.

You can commit the two skill files with the project to share them with your
team. Rerunning the installer keeps your edits. Add `--force` to replace your
copy with the bundled version.

## Record what you meant to make public

`atlas.json` sits at your app's root. Use it to record why a specific door is
public, which addresses are intentionally public, or which functions perform
your own sign-in checks. If a door hands a key to the browser on purpose, you
can record that too, naming the door and the key
(`"secrets": { "GET /rotate#PARTNER_SECRET": "<why>" }`): the report then
shows your reason instead of the problem, and never counts it as fixed. If that
door later sends a different key, it is raised again. Your agent can read a
“couldn't tell” receipt, inspect the code and suggest an entry for you to approve.

App Atlas verifies the file every time it reads the app. A function named
there counts as a check only where the code calls it before doing the work.
When a name or address matches nothing, App Atlas tells you.

## Scope and privacy

Treat the launch report as one input to a full security audit. It covers
the three stacks above and shows gaps where it can't follow the code.

The check runs locally with no account or telemetry. The optional AI layer
can write map descriptions and may send snippets to the provider you choose.
The check runs without that layer.

Install the CLI once with `npm install -g @app-atlas/cli` if you prefer typing
`app-atlas` directly.

## Project docs

See [CONTRIBUTING.md](CONTRIBUTING.md) to work on App Atlas and
[SPEC.md](SPEC.md) for the design. The [archive](docs/archive) contains the
[v0.31 README](docs/archive/README-v0.31.md), its images, the bake-off,
landscape and gap notes, the direction and launch notes, the field drives,
and the old fix list.

App Atlas is released under the [MIT License](LICENSE).
