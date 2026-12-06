/**
 * @fileoverview The `app-atlas` command line.
 *
 * Reached through `cli.ts`, which is the published bin and runs the two checks that
 * have to happen before any import of ours — the Node floor and Node's own SQLite
 * warning. Nothing here may be imported statically from there.
 *
 * Eight ways in, all doing the least surprising thing:
 *   app-atlas check [dir]    the report: is anything wrong, how App Atlas knows, what to do
 *   app-atlas intend <item>  record that something in the report is intended
 *   app-atlas [dir]          analyze, then open the Report
 *   app-atlas analyze [dir]  analyze only
 *   app-atlas serve [dir]    open the Report from a previous analysis
 *   app-atlas export [dir]   write ATLAS.md for a coding agent
 *   app-atlas mcp [dir]      answer a coding agent over the Model Context Protocol
 *   app-atlas init [dir]     teach the user's agent to write docstrings or run a check
 *
 * A monorepo runs the same pipeline once per app; `--watch` runs it again on every
 * save. Both go through `produceAtlas`, so a rebuild can never disagree with a first
 * run about what the code says.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Command, CommanderError, Option } from 'commander';
import pc from 'picocolors';
import open from 'open';
import { backbonePhrase, unreadBackbone } from './model/coverage.js';
import { analyzeProject, computeStats, TOOL_VERSION } from './analyze/index.js';
import { readComposePorts } from './analyze/boundaries/compose.js';
import { buildIgnoreMatcher } from './analyze/ignores.js';
import { countRepoLanguages, experimentalLanguagesPresent } from './analyze/project.js';
import type { PublishedPort } from './analyze/signals.js';
import { findWorkspace, workspaceScopeIgnores } from './analyze/workspace.js';
import type { Scope } from './analyze/workspace.js';
import { BACKEND_IDS } from './enrich/backends/index.js';
import type { EnrichReport } from './enrich/index.js';
import { describeRun, writeTheWords } from './enrich/session.js';
import { renderAtlasMarkdown } from './export/markdown.js';
import { renderWorkspaceMarkdown, type WorkspaceAtlas } from './export/workspace.js';
import { initConventions, initSkill } from './init.js';
import { describeChanges, diffAtlas } from './model/changes.js';
import type { ChangeNote } from './model/changes.js';
import { authHeadline } from './model/exposure.js';
import { AtlasGraph } from './model/graph.js';
import type { Atlas, DoorChange } from './model/types.js';
import { markStaleDocs } from './model/staleness.js';
import { startMcpServer } from './mcp/index.js';
import { isTrackedByGit } from './util/git.js';
import { displayPath } from './util/paths.js';
import { grammarTier } from './model/tiers.js';
import { atlasDbPath, atlasJsonPath, loadAtlas, persistAtlas, readScopes, scopesPath, writeScopes } from './model/store.js';
import { startServer } from './server/index.js';
import type { ScopeAtlas, ServerHandle } from './server/index.js';
import { watchProject } from './watch.js';
import { EXIT, runCheck, runIntend, type Analyzed, type CheckDeps, type CheckOptions, type IntendOptions } from './check/command.js';

interface SharedOptions {
  port: string;
  open: boolean;
  refs: boolean;
  maxFiles: string;
  json?: string | true;
  quiet: boolean;
  ignore?: string[];
  allLanguages?: boolean;
  languageNotice?: boolean;
  fresh?: boolean;
  watch?: boolean;
  scope?: string;
  ai: boolean;
  aiBackend?: string;
  aiModel?: string;
  aiMaxFiles?: string;
  aiYes?: boolean;
  refreshAi?: boolean;
}

/** Flags for the words layer, shared by the default command and `analyze`. */
function withAiOptions(command: Command): Command {
  return command
    // Deliberately not `--ai <backend>`: commander reads `--no-ai` as the negation of
    // an `ai` option, so the two would fight over the same destination.
    .option('--no-ai', "don't write new descriptions — keeps the ones already written")
    .option('--ai-backend <id>', `which backend to use: ${BACKEND_IDS.join(', ')}`, 'auto')
    .option('--ai-model <name>', "override the backend's default model")
    .option('--ai-max-files <number>', 'cap on files described in one pass', '400')
    .option('--ai-yes', 'approve metered API spending in advance (for scripts)')
    .option('--refresh-ai', 'discard cached descriptions and write them again');
}

const program = new Command().exitOverride();
const CACHE_IGNORE_NOTE = '  cache    .app-atlas/ has its own .gitignore for generated files';
const ALL_LANGUAGES_HELP = 'also read experimental Python, Go, C# and Rust source';

// The default command and the subcommands deliberately share flag names (`--port`,
// `--json`, `-q`). Without this, commander treats the shared ones as global and
// `app-atlas serve . --port 5000` silently keeps the default.
program.enablePositionalOptions();

// `check` is registered first so it leads `--help`: it is the command to run first.
program
  .command('check')
  .description('the report: is anything wrong, what exactly and how App Atlas knows, what to do (start here)')
  .argument('[dir]', 'project directory', '.')
  .option('--json', 'print the report as JSON')
  .option('--prompt <n|id>', "print one item's fix prompt, ready to paste into your agent")
  .option('--fail-on <what>', 'exit 1 on: problem, couldnt-tell or never', 'problem')
  .option('--since <git-ref>', 'also analyze that commit and say what is new, what is fixed and what it can no longer tell')
  .option('--all', "list every problem and every couldn't-tell, not just the ones to look at first")
  .option('--open', 'open the report in the browser too')
  .option('--scope <name>', 'in a monorepo, check only this app')
  .option('--all-languages', ALL_LANGUAGES_HELP)
  .option('-p, --port <number>', 'port for the browser, with --open', '4477')
  .addHelpText('after', '\nExit codes: 0 nothing to act on · 1 the --fail-on condition was met · 2 App Atlas could not answer.\n' +
    'With --since, --fail-on counts only what is new since that commit.')
  .action(async (dir: string, options: CheckOptions & { port?: string }) => {
    const allLanguages = options.allLanguages ?? program.opts<SharedOptions>().allLanguages;
    process.exitCode = await runCheck(dir, { ...options, allLanguages }, checkDeps(options.port));
  });

program
  .command('intend')
  .description('record in atlas.json that something the report raised is intended, then check again')
  .argument('[item]', 'an item number or id from `check`, a door ("POST /api/demo") or "<name> table"')
  .option('--reason <why>', 'why it is intended — what a reader sees instead of the warning')
  .option('--guard <name>', "record a function as one of this project's checks (requireTeam)")
  .option('--public <pattern>', 'record an address as public on purpose (/api/public/*)')
  .option('--table <name>', 'record a table as shared on purpose')
  .option('-C, --dir <dir>', 'project directory', '.')
  .option('--scope <name>', 'in a monorepo, the app it is about')
  .option('--all-languages', ALL_LANGUAGES_HELP)
  .action(async (item: string | undefined, options: IntendOptions & { dir: string }) => {
    const allLanguages = options.allLanguages ?? program.opts<SharedOptions>().allLanguages;
    process.exitCode = await runIntend(options.dir, item, { ...options, allLanguages }, checkDeps());
  });

withAiOptions(
  program
    .name('app-atlas')
    .description('Check and map TypeScript web apps built with agents.')
    .version(TOOL_VERSION)
    .argument('[dir]', 'project directory to analyze', '.')
    .option('-p, --port <number>', 'port for the local server', '4477')
    .option('--no-open', "don't open a browser")
    .option('--no-refs', 'skip the symbol-reference pass (faster on very large repos)')
    .option('--max-files <number>', 'maximum number of source files to analyze', '5000')
    .option('--ignore <glob...>', 'leave these paths out — example apps, vendored code')
    .option('--all-languages', ALL_LANGUAGES_HELP)
    .option('--fresh', 're-read every file instead of reusing the last run')
    .option('--scope <name>', 'in a monorepo, analyze only this app')
    .option('--watch', 'keep watching, and update the map when the code changes')
    .option('--json <path>', 'also write the JSON export to this path')
    .option('-q, --quiet', 'less output', false),
).action(async (dir: string, options: SharedOptions) => {
  const { atlas, scopes } = await runAnalysis(dir, options);
  const handle = await runServer(dir, atlas, scopes, options);
  if (options.watch) startWatching(dir, handle);
});

withAiOptions(
  program
    .command('analyze')
    .description('analyze a project and write its atlas to disk')
    .argument('[dir]', 'project directory to analyze', '.')
    .option('--no-refs', 'skip the symbol-reference pass (faster on very large repos)')
    .option('--max-files <number>', 'maximum number of source files to analyze', '5000')
    .option('--ignore <glob...>', 'leave these paths out — example apps, vendored code')
    .option('--all-languages', ALL_LANGUAGES_HELP)
    .option('--fresh', 're-read every file instead of reusing the last run')
    .option('--scope <name>', 'in a monorepo, analyze only this app')
    .option('--json [path]', 'write the JSON export to this path, or print it when no path is given')
    .option('-q, --quiet', 'less output', false),
).action(async (dir: string, options: SharedOptions) => {
  await runAnalysis(dir, options.json === true ? { ...options, quiet: true } : options);
});

program
  .command('serve')
  .description('serve an atlas that has already been analyzed')
  .argument('[dir]', 'project directory', '.')
  .option('-p, --port <number>', 'port for the local server', '4477')
  .option('--no-open', "don't open a browser")
  // Only the explain-on-click flags matter here; there is no pass to run or cap.
  .option('--no-ai', "don't offer to explain things on click")
  .option('--ai-backend <id>', `which backend to use: ${BACKEND_IDS.join(', ')}`, 'auto')
  .option('--ai-model <name>', "override the backend's default model")
  .action(async (dir: string, options: SharedOptions) => {
    const root = path.resolve(dir);

    // A workspace keeps one atlas per app, beside the app. The manifest at the root is
    // what turns those separate analyses back into one switcher.
    const scopes: ScopeAtlas[] = [];
    for (const scope of readScopes(root)) {
      const found = loadAtlas(path.join(root, scope.dir));
      if (found) scopes.push({ scope, atlas: found });
    }

    const atlas = scopes[0]?.atlas ?? loadAtlas(root);
    if (!atlas) {
      console.error(pc.red(`No atlas found in ${pc.bold(root)}.`));
      console.error(`Run ${pc.cyan('app-atlas analyze')} there first.`);
      process.exitCode = 1;
      return;
    }
    await runServer(dir, atlas, scopes, options);
  });

program
  .command('export')
  .description('write ATLAS.md — a compact map of your app for coding agents')
  .argument('[dir]', 'project directory', '.')
  .option('--md [path]', 'where to write it (default: ATLAS.md in the project)')
  .option('--stdout', 'print it instead of writing a file')
  .option('--scope <name>', 'in a monorepo, export this app')
  .action(async (dir: string, options: { md?: string | boolean; stdout?: boolean; scope?: string }) => {
    const root = path.resolve(dir);
    // In a workspace, an agent asking "what is this repo" should be handed the whole
    // repository, not whichever app happens to be listed first: one map with a short
    // section per package, plus the deployment and source files at the root. `--scope`
    // still narrows it to a single app's full map.
    const { scopes, hidden, repository } = await findWorkspace(root);
    const all = repository ? [...scopes, repository] : scopes;
    const picked = options.scope && [...all, ...hidden].find((scope) =>
      scope.id === options.scope || scope.name === options.scope);
    if (options.scope && !picked) {
      const names = all.map((scope) => scope.id).join(', ') || 'none';
      throw new Error(`No app called "${options.scope}" in this workspace. Found: ${names}`);
    }

    const target = path.resolve(root, typeof options.md === 'string' ? options.md : 'ATLAS.md');
    let markdown: string;
    if (all.length > 0 && !picked) {
      const entries = all.map((scope) => {
        const atlas = loadAtlas(path.join(root, scope.dir));
        // The root's saved atlas only counts when it was made as one section of this
        // workspace. One made by analyzing the whole folder covers every package as
        // well, and listing it here would count each package twice.
        return { scope, atlas: scope.dir === '.' && atlas?.meta.coverage?.wholeRepo !== false ? null : atlas };
      });
      if (!entries.some(({ atlas }) => atlas)) return missingAnalysis(root);
      markdown = renderWorkspaceMarkdown({
        kind: 'workspace', name: path.basename(root), rootDir: root, scopes: entries, omittedTestScopes: hidden,
      }, TOOL_VERSION);
    } else {
      const atlas = loadAtlas(picked ? path.join(root, picked.dir) : root);
      if (!atlas) return missingAnalysis(root);
      // Where it is going has to be settled before it is written, because a map somebody
      // commits says less than one they keep to themselves: a tracked file is read by
      // people who did not run the analysis (issue #69). `--stdout` is never shared: it
      // goes to whoever typed the command.
      const shared = !options.stdout && isTrackedByGit(target);
      markdown = renderAtlasMarkdown(new AtlasGraph(atlas), { toolVersion: TOOL_VERSION, shared });
    }
    if (options.stdout) {
      process.stdout.write(markdown);
      return;
    }

    fs.writeFileSync(target, markdown, 'utf8');

    const relative = displayPath(target);
    const size = Math.round(Buffer.byteLength(markdown) / 102.4) / 10;
    console.log('');
    console.log(`  ${pc.green('wrote')}  ${relative} ${pc.dim(`(${size} KB)`)}`);
    console.log('');
    console.log(pc.dim('  Point your coding agent at it — one line in CLAUDE.md or AGENTS.md:'));
    const subject = all.length > 0 && !picked ? 'this repository' : 'this app';
    console.log(pc.dim(`    Read ${path.basename(target)} before changing code. It is the map of ${subject}.`));
    console.log('');
  });

/**
 * What `check` and `intend` need from this file: the same analysis pipeline as `analyze`
 * (cache reused, AI never called, nothing printed but a progress line on a terminal's
 * stderr), and `serve` for `--open`.
 */
function checkDeps(port = '4477'): CheckDeps {
  const options: SharedOptions = { port, open: true, refs: true, maxFiles: '5000', quiet: true, ai: false, languageNotice: false };
  return {
    tty: Boolean(process.stdout.isTTY),
    width: process.stdout.columns,
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(`${text}\n`),
    analyze: async (dir, scope, allLanguages) => {
      const root = path.resolve(dir);
      if (process.stderr.isTTY) process.stderr.write(pc.dim(`Reading ${root}…\n`));
      const { atlas, scopes } = await runAnalysis(dir, { ...options, scope, allLanguages });
      if (scopes.length === 0) return { kind: 'app', root: atlas.meta.root, atlas };
      // Every app the workspace lists, so one that failed is said rather than left out.
      const { scopes: found, repository } = await findWorkspace(root);
      const listed = repository ? [...found, repository] : found;
      const done = new Map(scopes.map(({ scope: s, atlas: a }) => [s.id, a]));
      return {
        kind: 'workspace',
        root,
        name: path.basename(root),
        apps: listed.map((s) => ({
          id: s.id, name: s.name, dir: s.dir, atlas: done.get(s.id) ?? null,
          ...(done.has(s.id) ? {} : { reason: 'the analysis failed; run `app-atlas analyze` to see why' }),
        })),
      };
    },
    serve: async (dir: string, analyzed: Analyzed, { scope, allLanguages }) => {
      const scopes: ScopeAtlas[] = analyzed.kind === 'workspace'
        ? analyzed.apps.flatMap((app) => (app.atlas ? [{ scope: { id: app.id, name: app.name, dir: app.dir, kind: 'app' as const }, atlas: app.atlas }] : []))
        : [];
      const atlas = analyzed.kind === 'app' ? analyzed.atlas : scopes[0]?.atlas;
      if (!atlas) return;
      await runServer(dir, atlas, scopes, { ...options, scope, allLanguages, open: true });
    },
  };
}

function missingAnalysis(root: string): void {
  console.error(pc.red(`No atlas found in ${pc.bold(root)}.`));
  console.error(`Run ${pc.cyan('app-atlas analyze')} there first.`);
  process.exitCode = 1;
}

program
  .command('mcp')
  .description('answer a coding agent over the Model Context Protocol, on stdin and stdout')
  .argument('[dir]', 'project directory', '.')
  .action(async (dir: string) => {
    // Deliberately silent, and deliberately not an analysis. Under stdio transport
    // stdout carries the protocol and nothing else, and a client that starts its servers
    // at the beginning of a session will not wait forty seconds for a first answer — so
    // this reads the atlas `analyze` already wrote, and says so when there is not one.
    await startMcpServer({ root: path.resolve(dir) });
  });

program
  .command('init')
  .description('add App Atlas docstring conventions or install the Atlas check skill')
  .argument('[dir]', 'project directory', '.')
  .option('--file <name>', 'write to one specific file instead of the ones found')
  .addOption(new Option('--skill', 'install the Atlas check skill for Claude Code and Codex').conflicts('file'))
  .option('--force', 'replace changed Atlas skill files when installing')
  .action((dir: string, options: { file?: string; skill?: boolean; force?: boolean }) => {
    const root = path.resolve(dir);
    const results = options.skill ? initSkill(root, options.force) : initConventions(root, options.file);
    const verbs = {
      created: pc.green('created'),
      updated: pc.cyan('updated'),
      unchanged: pc.dim('already up to date'),
      kept: pc.yellow('kept your copy (use --force to replace it)'),
    };

    console.log('');
    for (const result of results) {
      const relative = displayPath(result.path, root);
      console.log(`  ${verbs[result.action]}  ${relative}`);
    }
    console.log('');
    if (options.skill) {
      console.log('  Ask your agent to run an atlas check.');
      console.log('');
      return;
    }
    console.log(pc.dim('  Your coding agent will now document as it builds, and App Atlas'));
    console.log(pc.dim('  reads those docstrings verbatim — free, and better than a guess.'));
    console.log('');
  });

/**
 * Analyze, write whatever words are available, save. Shared by the first run and by
 * every `--watch` rebuild, so the two can never drift into producing different atlases.
 */
async function produceAtlas(
  root: string,
  options: SharedOptions,
  run: {
    quiet: boolean;
    neverAsk?: boolean;
    /** What to call this app, when the workspace has a better name than package.json. */
    name?: string;
    /**
     * The directory the user named, when `root` is one app we picked out of it. This is
     * the only place that knows the difference, because it is the only place the user's
     * own argument survives: everything below has already been narrowed.
     */
    repoRoot?: string;
    /** False for one package of a workspace — see DiscoverOptions.inheritDeploymentFiles. */
    inheritDeploymentFiles?: boolean;
    workspaceScope?: boolean;
    onProgress?: (stage: string, done: number, total: number) => void;
  },
): Promise<{ atlas: Atlas; words: EnrichReport | null; dbPath: string; jsonPath: string }> {
  const { atlas } = await analyzeProject(root, {
    maxFiles: Number(options.maxFiles ?? 5000) || 5000,
    ignore: options.ignore,
    allLanguages: options.allLanguages === true,
    followReferences: options.refs !== false,
    cache: options.fresh ? 'refresh' : 'use',
    repoRoot: run.repoRoot,
    inheritDeploymentFiles: run.inheritDeploymentFiles,
    onProgress: run.onProgress,
  });

  // Set before anything is written, so the name on disk is the name in the switcher.
  if (run.name) atlas.meta.name = run.name;
  if (atlas.meta.coverage) {
    if (run.workspaceScope) atlas.meta.coverage.wholeRepo = false;
    if (!options.allLanguages) {
      const skipped = await experimentalLanguagesPresent(root, options.ignore);
      if (skipped.length) atlas.meta.coverage.skippedLanguages = skipped;
    }
  }

  // The atlas the last successful run left behind, read before this one overwrites it.
  // It is the baseline for both of the questions that need two snapshots to answer:
  // which docstrings the code has outgrown, and what moved since Tuesday.
  const previous = loadAtlas(root);

  // The docstrings the repo already has are in the atlas by now. Everything below
  // fills the gaps they leave — and, on a repeat run, mostly just reads the cache.
  markStaleDocs(previous, atlas);
  const words = await writeTheWords({
    root,
    atlas,
    enabled: options.ai !== false,
    backendId: options.aiBackend,
    model: options.aiModel,
    maxFiles: Number(options.aiMaxFiles ?? 400) || 400,
    refresh: Boolean(options.refreshAi),
    assumeYes: Boolean(options.aiYes),
    neverAsk: run.neverAsk,
    quiet: run.quiet,
    onProgress: run.onProgress,
  });

  // Descriptions were written and stale docstrings flagged after the counting was
  // done, so the numbers are counted again rather than left subtly wrong. Counted from
  // the nodes — which is why the one stat that is *about the files that never became
  // nodes* has to be carried over by hand, or the recount silently drops the backbone
  // hedge (#171): it did, and huginn printed its unhedged sliver again.
  // Both of them, and the second is here because the first's warning was not enough.
  // #257 added `unreadFrameworks` — a stat about routes that never became nodes, for
  // exactly the same reason — and this recount silently ate it, so every CLI run since
  // #263 gave an Axum crate no auth sentence at all while its own archetype said the
  // routes were unread. The suite stayed green because it asserted through
  // `analyzeProject`, which was never the broken path (#270).
  const carried = {
    ...(atlas.meta.stats.unreadLanguages?.length ? { unreadLanguages: atlas.meta.stats.unreadLanguages } : {}),
    ...(atlas.meta.stats.unreadFrameworks?.length ? { unreadFrameworks: atlas.meta.stats.unreadFrameworks } : {}),
    // The access gate and the unread-registration count are facts about the run, not the
    // nodes, and would vanish in this recount the same way (WP2).
    ...(atlas.meta.stats.accessGate ? { accessGate: atlas.meta.stats.accessGate } : {}),
    ...(atlas.meta.stats.unreadRoutes ? { unreadRoutes: atlas.meta.stats.unreadRoutes } : {}),
  };
  atlas.meta.stats = { ...computeStats(atlas.nodes, atlas.edges), ...carried };

  // Worked out here and stamped onto the atlas rather than recomputed by each screen,
  // because `export` and `serve` run in later processes by which time the baseline has
  // been overwritten — and because the summary, the brief and the web app saying
  // different things about the same week would be worse than saying nothing.
  atlas.meta.changes = diffAtlas(previous, atlas);

  const { dbPath, jsonPath } = persistAtlas(root, atlas, typeof options.json === 'string' ? options.json : undefined);
  return { atlas, words, dbPath, jsonPath };
}

interface AnalysisOutcome {
  /** The atlas the map opens on. */
  atlas: Atlas;
  /** Every app in the workspace, or empty for an ordinary repo. */
  scopes: ScopeAtlas[];
}

async function runAnalysis(dir: string, options: SharedOptions, neverAsk = false): Promise<AnalysisOutcome> {
  const root = path.resolve(dir);
  const quiet = Boolean(options.quiet);
  if (!options.allLanguages && options.languageNotice !== false) {
    // Stderr keeps `analyze --json` machine-readable. Say it once for the whole repo.
    const skipped = await experimentalLanguagesPresent(root, options.ignore);
    if (skipped.length) console.error(`Skipped ${skipped.join(', ')} files. Use --all-languages to include them.`);
  }

  if (!quiet) {
    console.log('');
    console.log(`${pc.bold(pc.cyan('App Atlas'))} ${pc.dim(`v${TOOL_VERSION}`)}`);
    console.log(pc.dim(`Reading ${root}`));
    console.log('');
  }

  const { scopes: found, hidden, repository } = await findWorkspace(root);
  const scopes = repository ? [...found, repository] : found;
  const all = [...scopes, ...hidden];
  if (!options.scope && scopes.length > 1) return runWorkspaceAnalysis(root, scopes, options, hidden);

  // A named scope is searched among the hidden ones too: somebody who types
  // `--scope fixture-basic` has out-argued the heuristic that left it off the list, and
  // a rule about what is worth *listing* must not decide what they may look at (#185).
  const picked = options.scope && all.find((scope) => scope.id === options.scope || scope.name === options.scope);
  if (options.scope && !picked) {
    const names = scopes.map((scope) => scope.id).join(', ') || 'none';
    throw new Error(`No app called "${options.scope}" in this workspace. Found: ${names}`);
  }
  // One picked app is analyzed where it lives, so its cache and its atlas end up beside
  // it exactly as they would in a repo of its own, and packages nested inside it are
  // left to their own maps. The directory the user named still goes with it, because
  // the deployment file describing that app's stack is normally above it — narrowing
  // the code must not narrow the repo.
  const target = picked ? path.join(root, picked.dir) : root;
  const scopedOptions = picked
    ? { ...options, ignore: [...(options.ignore ?? []), ...workspaceScopeIgnores(all, picked.dir)] }
    : options;
  const atlas = await runSingleAnalysis(target, scopedOptions, root, Boolean(picked), neverAsk);
  if (options.json === true) process.stdout.write(JSON.stringify(atlas) + '\n');
  return { atlas, scopes: [] };
}

async function runSingleAnalysis(
  root: string, options: SharedOptions, repoRoot: string, workspaceScope: boolean, neverAsk: boolean,
): Promise<Atlas> {
  const quiet = Boolean(options.quiet);
  const started = Date.now();
  const interactive = Boolean(process.stdout.isTTY);
  let lastStage = '';
  let hintShown = false;
  const { atlas, words, dbPath, jsonPath } = await produceAtlas(root, options, {
    quiet,
    neverAsk,
    repoRoot,
    workspaceScope,
    onProgress: (stage, done, total) => {
      if (quiet) return;
      const finished = total > 0 && done >= total;

      // Big repos are slow on the first pass; say so rather than looking hung.
      if (!hintShown && stage === 'Reading files' && total > 800 && options.refs !== false) {
        hintShown = true;
        console.log(
          pc.dim(`  ${total} files — the first pass takes a minute. Use --no-refs for a quicker structural map.`),
        );
      }

      if (!interactive) {
        // Piped output has no cursor to rewind, so report each stage exactly once.
        if (finished && stage !== lastStage) {
          lastStage = stage;
          console.log(`${pc.dim('·')} ${stage}${total > 1 ? ` (${total})` : ''}`);
        }
        return;
      }
      const suffix = total > 1 ? ` ${done}/${total}` : '';
      process.stdout.write(`\r${pc.dim('·')} ${stage}${suffix}${' '.repeat(12)}`);
      if (finished && stage !== lastStage) {
        lastStage = stage;
        process.stdout.write('\n');
      }
    },
  });

  if (!quiet) {
    const s = atlas.meta.stats;
    console.log('');
    console.log(pc.bold(`  ${atlas.meta.name}`));
    if (atlas.meta.frameworks.length > 0) {
      console.log(pc.dim(`  ${atlas.meta.frameworks.join(' · ')}`));
    }
    // Said before the numbers, not after, because it is a statement about what all of
    // them are worth.
    const tier = grammarTier(atlas.nodes);
    if (tier) console.log(pc.dim(`  ${tier.display} read by grammar, not by a compiler — links between files are likely, not certain.`));
    // Louder than dim and above everything it discredits (#171): huginn's 469 Ruby
    // files were mapped as "18 files, 1 way in", every count true and the whole thing
    // a lie of omission. When most of a repository is in a language App Atlas cannot
    // read, the counts below describe the sliver, and saying so is the map's first job.
    const backbone = unreadBackbone(s.unreadLanguages, s.files);
    if (backbone) {
      console.log(
        pc.yellow(
          `  most of this repository is ${backbonePhrase(backbone)}, which App Atlas cannot read — ` +
            `the numbers below cover only the ${s.files.toLocaleString('en-US')} ${s.files === 1 ? 'file' : 'files'} it can`,
        ),
      );
    } else if (path.resolve(repoRoot) !== path.resolve(root)) {
      // `--scope frontend-discourse` narrows to one package, and the package is readable
      // TypeScript, so the hedge above stays quiet while 7,153 unread Ruby files sit
      // around it (#273). Narrowing the code must not narrow the repo — the same reason
      // this function is handed a `repoRoot` at all — and a reader who picked one of 52
      // packages is owed the same sentence the workspace listing gives.
      //
      // Only in the `else`. A package that is itself mostly unread has already said so,
      // and two yellow lines a clause apart teach a reader to skip both.
      const around = await countRepoLanguages(repoRoot, options.ignore, options.allLanguages === true);
      const outside = unreadBackbone(around.unreadLanguages, around.read);
      if (outside) {
        console.log(
          pc.yellow(
            `  most of the repository around this package is ${backbonePhrase(outside)}, ` +
              'which App Atlas cannot read — the numbers below cover this package only',
          ),
        );
      }
    }
    // Above the counts, because "what did it do to my app since Tuesday" is the question
    // somebody who let an agent write code all weekend came here with. The counts are
    // the answer to a question they already know the shape of.
    printChanges(atlas.meta.changes);
    console.log('');
    console.log(`  ${pad(s.files)} files       ${pad(s.functions)} functions`);
    console.log(`  ${pad(s.modules)} folders     ${pad(s.types)} types`);
    console.log(`  ${pad(s.imports)} imports     ${pad(s.references)} references`);
    console.log('');
    console.log(`  ${pad(s.endpoints)} ${plural(s.endpoints, 'way in', 'ways in').padEnd(12)}${pad(s.services)} ${plural(s.services, 'service', 'services')}`);
    console.log(`  ${pad(s.stores)} ${plural(s.stores, 'data store', 'data stores').padEnd(12)}${pad(s.envVars)} ${plural(s.envVars, 'env variable', 'env variables')}`);
    // The one number worth interrupting for — and the caveats that keep it honest.
    const auth = authHeadline(s);
    if (auth) {
      console.log(auth.tone === 'warn' ? pc.yellow(`  ${auth.headline}`) : pc.green(`  ${auth.headline}`));
      for (const caveat of auth.caveats) console.log(pc.dim(`  ${caveat}`));
    }
    console.log('');
    // Nobody writes a docstring in a file a generator rewrites, so counting those in the
    // denominator scores a repo on work it must not do (#126). One package read 0% while
    // its hand-written files were a small minority of the count.
    const generated = s.generatedFiles ?? 0;
    const ownFiles = Math.max(0, s.files - generated);
    const documented = ownFiles > 0 ? Math.round((s.documentedFiles / ownFiles) * 100) : 0;
    // Nothing to score is not a score of nothing (#184). spring-petclinic printed
    // `0% of files have a docstring (0/0)` one line under the sentence explaining that
    // its 49 Java files were never read — the honest admission contradicted by a grade,
    // and `0%` is the worst mark on the scale. Also reachable on a package whose files
    // are all generated, which #126 says nobody should be documenting anyway.
    // The percentage is worth printing at every level; the instruction is not. A repo
    // that documents every file was told to go and learn how to document files (#124),
    // which is the tool failing to read its own number directly under the auth headline
    // — the one sentence here that most needs believing. Silence is the reward.
    const nudge =
      s.documentedFiles < ownFiles ? ` Run ${pc.cyan('app-atlas init')} to teach your agent to write them.` : '';
    const aside = generated > 0 ? `, ${generated} generated ${plural(generated, 'file', 'files')} aside` : '';
    if (ownFiles > 0) {
      console.log(
        pc.dim(
          `  ${documented}% of files have a docstring App Atlas can read (${s.documentedFiles}/${ownFiles}${aside}).${nudge}`,
        ),
      );
    }
    if (s.staleDocs > 0) {
      console.log(
        pc.yellow(
          `  ${s.staleDocs} ${plural(s.staleDocs, 'docstring describes', 'docstrings describe')} code that has changed since it was written.`,
        ),
      );
    }
    for (const line of words ? describeRun(words) : []) console.log(pc.dim(line));
    console.log('');
    console.log(pc.dim(`  atlas    ${displayPath(dbPath)}`));
    console.log(pc.dim(`  export   ${displayPath(jsonPath)}`));
    // Writing into somebody's repo without saying so is the thing to avoid here, and
    // that applies to `.gitignore` as much as to `.app-atlas/` (#113).
    if (fs.existsSync(path.join(root, '.app-atlas', '.gitignore'))) console.log(pc.dim(CACHE_IGNORE_NOTE));
    const pace = atlas.meta.incremental;
    const skipped = pace && pace.reused > 0 ? `, ${pace.reused} unchanged since the last run` : '';
    console.log(pc.dim(`  analyzed in ${((Date.now() - started) / 1000).toFixed(1)}s${skipped}`));
    for (const warning of atlas.meta.warnings.slice(0, 5)) {
      console.log(pc.yellow(`  ! ${warning}`));
    }
    if (atlas.meta.warnings.length > 5) {
      console.log(pc.yellow(`  ! ...and ${atlas.meta.warnings.length - 5} more warnings`));
    }
    console.log('');
  }

  return atlas;
}

/** Enough named doors to act on; past this the list stops being read and starts being scrolled. */
const MAX_DOORS_PRINTED = 6;

/**
 * What moved since the last run, printed above the numbers.
 *
 * Doors are named individually under the sentence that is about them, because "2 new
 * routes have no auth check" sends somebody hunting through a table and the whole point
 * of this block is that they should not have to. Everything else stays a count.
 */
function printChanges(changes: Atlas['meta']['changes']): void {
  const report = describeChanges(changes);
  if (!report) return;

  console.log('');
  const paint = report.tone === 'warn' ? pc.yellow : report.tone === 'ok' ? pc.green : pc.dim;
  printNote(report.headline, paint);
  for (const line of report.lines) printNote(line, pc.dim);
}

function printNote(note: ChangeNote, paint: (text: string) => string): void {
  console.log(paint(`  ${note.text}`));
  for (const door of note.doors.slice(0, MAX_DOORS_PRINTED)) {
    console.log(paint(`    ${doorLine(door)}`));
  }
  const hidden = note.doors.length - MAX_DOORS_PRINTED;
  if (hidden > 0) console.log(paint(`    ...and ${hidden} more`));
}

/** "POST /api/reset  writes data  src/api/reset.ts:12" — the name, the stakes, where to look. */
function doorLine(door: DoorChange): string {
  const where = door.path ? `${door.path}${door.line ? `:${door.line}` : ''}` : '';
  return [door.name, door.writes ? 'writes data' : '', where].filter(Boolean).join('  ');
}

/**
 * A monorepo becomes one atlas per app rather than one atlas of everything (SPEC.md
 * 5.6). That is a readability decision before a technical one: a single map of six apps
 * is exactly the hairball this tool exists to avoid, and "my web app" is how people
 * talk about their own repo anyway.
 *
 * Each app is analyzed in its own directory, so its cache and its atlas sit beside it
 * and running `app-atlas apps/web` on its own is the same operation. Only the manifest
 * at the root knows they are related.
 */
async function runWorkspaceAnalysis(
  root: string,
  scopes: Scope[],
  options: SharedOptions,
  /** Declared workspace members left out because they are test fixtures (#185). */
  hidden: Scope[],
): Promise<AnalysisOutcome> {
  const quiet = Boolean(options.quiet);
  const started = Date.now();
  const apps = scopes.filter((s) => s.kind === 'app').length;
  const hiddenTests = hidden.length;

  if (!quiet) {
    console.log(
      `  ${pc.bold(String(scopes.length))} ${plural(scopes.length, 'package', 'packages')} in this workspace` +
        (apps > 0 && apps < scopes.length ? pc.dim(`, ${apps} of them ${plural(apps, 'an app', 'apps')}`) : ''),
    );
    // Above the list, because it is about what every line of it is worth (#273). The
    // per-map hedge cannot reach here: discourse's Rails application is in none of the 52
    // packages, so there is no map for it to appear on, and the reader gets 52 confident
    // package lines with no hint that the application is not among them. Said once, at
    // the level it is true of — `repoPublishedPorts` below is the same shape of fact and
    // the precedent for saying it here.
    const repo = await countRepoLanguages(root, options.ignore, options.allLanguages === true);
    const backbone = unreadBackbone(repo.unreadLanguages, repo.read);
    if (backbone) {
      console.log(
        pc.yellow(
          `  most of this repository is ${backbonePhrase(backbone)}, which App Atlas cannot read — ` +
            `every package below is drawn from the ${repo.read.toLocaleString('en-US')} ` +
            `${repo.read === 1 ? 'file' : 'files'} it can`,
        ),
      );
    }
    // Said, not silently dropped (#185, and #143's aside is the precedent). A list that
    // quietly omits a third of what the manifest declares reads as "this is all there
    // is", and somebody looking for a fixture would conclude the tool cannot see it.
    if (hiddenTests > 0) {
      console.log(
        pc.dim(
          `  ${hiddenTests} more ${plural(hiddenTests, 'is a test fixture', 'are test fixtures')} the workspace ` +
            'declares — left out, because a fixture is not an app',
        ),
      );
    }
    console.log('');
  }

  const results: ScopeAtlas[] = [];
  const failures = new Map<string, string>();
  const width = Math.max(...scopes.map((s) => s.name.length));

  for (const scope of scopes) {
    try {
      const scopedOptions = {
        ...options,
        json: undefined,
        ignore: [...(options.ignore ?? []), ...workspaceScopeIgnores([...scopes, ...hidden], scope.dir)],
      };
      const { atlas } = await produceAtlas(path.join(root, scope.dir), scopedOptions, {
        quiet: true,
        workspaceScope: true,
        neverAsk: true,
        name: scope.name,
        repoRoot: root,
        // The compose file at the top of a monorepo describes the stack the *repo*
        // deploys, not this one package. Handing it to every scope gave documenso's
        // `packages/assets` — which contains no source files at all — fourteen published
        // ports, and turned fourteen facts into 224 (#143). A package that keeps its own
        // compose file still gets it: the search now starts at the package.
        inheritDeploymentFiles: false,
      });
      results.push({ scope, atlas });
      if (!quiet) console.log(`  ${pc.bold(scope.name.padEnd(width))}  ${scopeLine(atlas)}`);
    } catch (err) {
      // One package that will not parse must not cost someone the other five.
      failures.set(scope.id, (err as Error).message);
      if (!quiet) console.log(`  ${pc.bold(scope.name.padEnd(width))}  ${pc.yellow('could not be read')}`);
    }
  }

  if (results.length === 0) throw new Error(`None of the packages could be analyzed. ${failures.values().next().value ?? ''}`);

  writeScopes(
    root,
    results.map(({ scope }) => scope),
  );

  if (options.json) {
    const succeeded = new Map(results.map(({ scope, atlas }) => [scope.id, atlas]));
    const workspace: WorkspaceAtlas = {
      kind: 'workspace', name: path.basename(root), rootDir: root, omittedTestScopes: hidden,
      scopes: scopes.map((scope) => {
        const atlas = succeeded.get(scope.id) ?? null;
        return atlas ? { scope, atlas } : { scope, atlas, reason: failures.get(scope.id) };
      }),
    };
    const json = JSON.stringify(workspace) + '\n';
    if (options.json === true) process.stdout.write(json);
    else {
      const file = path.resolve(options.json);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, json, 'utf8');
    }
  }

  if (!quiet) {
    // The stack the repo deploys, reported once at the level it is true of. No package
    // inherits these any more (#143), and the alternative to saying it here is not
    // saying it at all — a published database port is exactly the fact #73 added them
    // for, and dropping it to fix a duplication would be trading one wrong map for
    // another.
    const stack = repoPublishedPorts(root, options.ignore);
    if (stack.length > 0) {
      console.log('');
      const files = new Set(stack.map((p) => p.configPath)).size;
      console.log(
        `  ${pc.dim('the repo publishes')} ${pc.bold(String(stack.length))} ` +
          pc.dim(`${plural(stack.length, 'port', 'ports')} from ${files} ${plural(files, 'deployment file', 'deployment files')}, ` +
            'belonging to the stack rather than to any one package'),
      );
      for (const port of stack.slice(0, 6)) {
        const where = port.bindAddress ?? 'every interface';
        console.log(pc.dim(`    ${port.configPath}  ${port.hostPort ?? '?'} on ${where} → ${port.target}`));
      }
      if (stack.length > 6) console.log(pc.dim(`    …and ${stack.length - 6} more`));
    }

    console.log('');
    console.log(pc.dim(`  atlas    ${displayPath(scopesPath(root))}`));
    if (fs.existsSync(path.join(root, '.app-atlas', '.gitignore'))) console.log(pc.dim(CACHE_IGNORE_NOTE));
    console.log(pc.dim(`  analyzed in ${((Date.now() - started) / 1000).toFixed(1)}s`));
    for (const [id, failure] of failures) console.log(pc.yellow(`  ! ${id}: ${failure}`));
    console.log('');
  }

  return { atlas: results[0].atlas, scopes: results };
}

/**
 * The ports the repo's own deployment files publish, minus any that belong to a package.
 *
 * Scopes stopped inheriting deployment files from above in #143, which is right — no
 * package publishes the repo's Postgres port — but it would have taken fourteen real
 * doors off documenso's map entirely, and #73 exists because a missing published port is
 * the thing an exported brief must never omit. So they are reported once, here, at the
 * only level they are true of.
 *
 * A compose file that lives *inside* a package is that package's own and is already on
 * its map, so it is dropped here rather than said twice.
 *
 * `--ignore` reaches here too. This line is printed from a second scan of the same repo
 * the atlases came from, and a flag that holds for the maps but not for the summary
 * under them is the kind of difference nobody can see and everybody has to trust.
 */
function repoPublishedPorts(root: string, ignore: string[] | undefined): PublishedPort[] {
  const scopeDirs = readScopes(root)
    .map((scope) => scope.dir)
    .filter((dir) => dir && dir !== '.');
  return readComposePorts(root, root, buildIgnoreMatcher(root, ignore ?? [])).filter(
    (port) => !scopeDirs.some((dir) => port.configPath === dir || port.configPath.startsWith(`${dir}/`)),
  );
}

/** One line per app: size, doors, and the number worth interrupting for. */
function scopeLine(atlas: Atlas): string {
  const s = atlas.meta.stats;
  const parts = [`${s.files} ${plural(s.files, 'file', 'files')}`];
  if (s.endpoints > 0) parts.push(`${s.endpoints} ${plural(s.endpoints, 'way in', 'ways in')}`);
  if (s.services > 0) parts.push(`${s.services} ${plural(s.services, 'service', 'services')}`);

  const line = pc.dim(parts.join(pc.dim(' · ')));
  // The access verdicts, when the atlas has them — the same four numbers the summary
  // and every other surface quote, so a monorepo's table cannot disagree with the
  // app's own screen. "Couldn't tell" is never folded into "open".
  const access = s.access;
  const doors = access ? access.checked + access.intendedOpen + access.unknown + access.open : 0;
  if (access && doors > 0) {
    if (s.accessGate && !s.accessGate.readable) {
      return `${line}  ${pc.yellow("can't read how this app registers routes yet")}`;
    }
    const text = `${access.checked} checked · ${access.intendedOpen} open on purpose · ${access.unknown} couldn't tell · ${access.open} open`;
    return `${line}  ${access.open > 0 ? pc.yellow(text) : pc.dim(text)}`;
  }
  if (s.routes === 0) return line;
  // Short enough for a table, and never greener than the truth: a repo whose checks
  // are hidden in a file we could not parse must not read as a clean bill of health.
  const unlinked = s.unlinkedRoutes ?? 0;
  // Set aside for the same arithmetic reason `authHeadline` sets it aside: a route the
  // suite declared is not one this app serves, so it is not in the denominator of a
  // sentence about how many of them are checked (#247).
  const inTest = s.testRoutes ?? 0;
  const assessed = Math.max(0, s.routes - unlinked - inTest);
  // …nor one whose handlers were never followed. With every route set aside, all three
  // counts below are zero and the green sentence would be the only one left (#139).
  if (assessed === 0) {
    const reason =
      inTest > unlinked ? 'declared by the test suite' : `not followed to a handler`;
    return `${line}  ${pc.yellow(`${s.routes} ${plural(s.routes, 'route', 'routes')} ${reason}`)}`;
  }
  if (s.unprotectedRoutes > 0) {
    return `${line}  ${pc.yellow(`${s.unprotectedRoutes} of ${assessed} routes unprotected`)}`;
  }
  if (s.unreadableRoutes > 0) {
    return `${line}  ${pc.yellow(`${s.unreadableRoutes} of ${assessed} routes behind a file I could not read`)}`;
  }
  if (unlinked > 0) {
    return `${line}  ${pc.yellow(`${unlinked} of ${s.routes} routes not followed to a handler`)}`;
  }
  return s.publicRoutes > 0
    ? `${line}  ${pc.green('every route is checked or public on purpose')}`
    : `${line}  ${pc.green('every route checks who is calling')}`;
}

async function runServer(
  dir: string,
  atlas: Atlas,
  scopes: ScopeAtlas[],
  options: SharedOptions,
): Promise<ServerHandle> {
  const handle = await startServer({
    atlas,
    scopes,
    repoRoot: path.resolve(dir),
    reanalyze: () => runAnalysis(dir, { ...options, quiet: true, json: undefined }, true),
    port: Number(options.port ?? 4477) || 4477,
    ai: {
      enabled: options.ai !== false,
      backendId: options.aiBackend,
      model: options.aiModel,
    },
  });
  console.log(`  ${pc.green('▸')} ${pc.bold('Your atlas is at')} ${pc.cyan(handle.url)}`);
  if (scopes.length > 1) {
    console.log(pc.dim(`    Switch between ${scopes.length} apps at the top of the page.`));
  }
  console.log(pc.dim('    Press Ctrl+C to stop.'));
  console.log('');

  if (options.open !== false) {
    try {
      await open(handle.url);
    } catch {
      /* a browser is a nicety, not a requirement */
    }
  }

  const shutdown = async () => {
    await handle.close().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return handle;
}

/**
 * Keeps the map honest while someone — or something — is editing the code.
 *
 * The rebuild is the same pipeline as a normal run, so nothing can drift; the cache
 * means it only re-reads what changed. The one difference is that it never stops to ask
 * about spending money: a question that appears mid-edit, over and over, is not consent.
 */
function startWatching(dir: string, handle: ServerHandle): void {
  const root = path.resolve(dir);
  console.log(pc.dim('    Watching for changes — the map updates itself.'));
  console.log('');

  const watcher = watchProject({
    root,
    onChange: async (paths) => {
      const started = Date.now();
      const atlas = await handle.refresh();

      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      console.log(`  ${pc.green('↻')} ${describeChange(paths)} ${pc.dim(`· ${seconds}s`)}`);

      // Somebody watching their agent work should hear about a new open door the moment
      // it appears, not next Tuesday. Read off the same diff every other surface reads,
      // which also means naming the door rather than reporting that a total went up —
      // one route closing while another opens used to net out to silence.
      const doors = atlas.meta.changes?.doors;
      for (const door of doors?.newOpen ?? []) {
        console.log(pc.yellow(`    new, and nothing checks it: ${doorLine(door)}`));
      }
      for (const door of doors?.lostCheck ?? []) {
        console.log(pc.yellow(`    the auth check is gone from: ${doorLine(door)}`));
      }
    },
    onError: (err) => console.error(pc.yellow(`  ! Watching stopped working: ${err.message}`)),
  });

  process.on('SIGINT', () => watcher.close());
  process.on('SIGTERM', () => watcher.close());
}

/** "src/lib/db.ts and 2 more" — the first name is the useful part, the count is context. */
function describeChange(paths: string[]): string {
  if (paths.length === 0) return 'something changed';
  const [first, ...rest] = paths;
  return rest.length === 0 ? first : `${first} and ${rest.length} more`;
}

function pad(value: number): string {
  return String(value).padStart(5, ' ');
}

function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}

program.parseAsync(process.argv).catch((err: unknown) => {
  if (err instanceof CommanderError) {
    process.exitCode = err.exitCode === 0 ? EXIT.ok : EXIT.error;
    return;
  }
  console.error('');
  console.error(pc.red(`App Atlas failed: ${(err as Error).message}`));
  if (process.env.APP_ATLAS_DEBUG) console.error(err);
  process.exitCode = 1;
});

export { atlasDbPath, atlasJsonPath };
