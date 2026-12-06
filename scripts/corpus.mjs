/**
 * @fileoverview Measures the built App Atlas command against hand-read answer sheets.
 *
 * v0.31 treats a guard with certain, likely or possible confidence as a check.
 * Its verified webhooks and explicit public, sign-in and page explanations map
 * to intended-open. Unreadable, generated and unlinked doors map to unknown.
 * Its worth-a-look and identity-only explanations, and auth-relevant doors with
 * no guards or explanation, map to the old "no auth check" warning (open).
 * A current access verdict always takes precedence over this approximation.
 *
 * Two measures of "found" for each real problem. **Raw**: the atlas holds the fact (a
 * red door, a broad table rule, a secret finding). **On the report**: the Report a person
 * actually reads (`buildReport`) lists it as a problem under the sheet's question, on
 * the sheet's door or table or with the sheet's line in its receipt. The report is what
 * the user sees, so it has its own gate too: no report problem may point at a door the
 * sheet calls checked or public-ok, or at a table whose rules the sheet says are owner-only
 * or service-only (a false red on the report), and every problem under "look at this"
 * must have a receipt.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const webKinds = new Set(['http-route', 'server-action', 'webhook', 'realtime']);
const truthVerdicts = { checked: 'checked', 'public-ok': 'intended-open', 'open-problem': 'open' };
const verdicts = new Set([...Object.values(truthVerdicts), 'unknown']);
const metrics = ['labelled', 'correct', 'falseRed', 'falseGreen', 'unknown', 'other', 'missed', 'differentPath', 'extra'];
const inventories = ['stores', 'services', 'env'];

/** Converts equivalent parameter spellings to a shared route key without changing literal segments. */
export function normalizeRoute(route) {
  if (route === '*') return '/*';
  return route.replace(/\/+$/, '')
    .split('/')
    .map((segment) => {
      if (/^\[\[?\.\.\.[^\]]+\]\]?$/.test(segment) || segment === '*') return '*';
      if (/^(?::[\w-]+|\{[^{}]+\}|\[[^\[\]]+\])$/.test(segment)) return ':';
      return segment;
    })
    .join('/') || '/';
}

function doorKey({ method, route }) {
  return `${method.toUpperCase()} ${method.toUpperCase() === 'ACTION' ? route : normalizeRoute(route)}`;
}

function verdictOf(meta) {
  if (meta.access?.verdict !== undefined) {
    if (!verdicts.has(meta.access.verdict)) throw new Error(`Unrecognized access verdict: ${meta.access.verdict}`);
    return meta.access.verdict;
  }
  if (meta.verified) return 'intended-open';
  if (meta.guards?.some(({ confidence }) => ['certain', 'likely', 'possible'].includes(confidence))) return 'checked';
  if (['page', 'auth-mount', 'declared-public'].includes(meta.open?.kind)) return 'intended-open';
  if (meta.open && !['worth-a-look', 'identity-only'].includes(meta.open.kind)) return 'unknown';
  if (meta.generatedEntry || meta.handlerUnlinked || meta.guards?.length) return 'unknown';
  return webKinds.has(meta.endpointKind) ? 'open' : 'unknown';
}

function observedDoors(nodes) {
  const doors = new Map();
  for (const node of nodes) {
    const { meta = {} } = node;
    if (node.kind !== 'endpoint' || !webKinds.has(meta.endpointKind) || !meta.method) continue;
    const route = meta.endpointKind === 'server-action'
      ? `${meta.sites?.[0]?.path ?? node.path}#${node.name}`
      : meta.route;
    if (!route) continue;
    const key = doorKey({ method: meta.method, route });
    const item = doors.get(key) ?? { method: meta.method, route, nodes: [] };
    item.nodes.push(node);
    doors.set(key, item);
  }
  return doors;
}

function prefixed(expected, observed) {
  const [method, route] = expected.split(/ (.*)/s);
  const [observedMethod, observedRoute] = observed.split(/ (.*)/s);
  return method === observedMethod && method !== 'ACTION'
    && observedRoute.startsWith('/') && observedRoute !== '/'
    && !/^\/(?:\*|:)$/.test(observedRoute)
    && route.length > observedRoute.length && route.endsWith(observedRoute);
}

function matchDoors(labels, observed) {
  const available = new Map(observed);
  const matches = labels.map((label) => {
    const key = doorKey(label);
    const found = available.get(key) ?? null;
    available.delete(key);
    return { label, key, found, differentPath: false };
  });
  const unmatched = matches.filter(({ found }) => !found);
  const candidates = new Map(unmatched.map((match) => [
    match, [...available.keys()].filter((key) => prefixed(match.key, key)),
  ]));
  for (const [match, keys] of candidates) {
    if (keys.length !== 1) continue;
    const [key] = keys;
    if ([...candidates.values()].filter((other) => other.includes(key)).length !== 1) continue;
    match.found = available.get(key);
    match.differentPath = true;
    available.delete(key);
  }
  return { matches, remaining: [...available.values()] };
}

const storeKinds = new Map([
  ['cloudflared1', 'd1'], ['cloudflarekv', 'kv'], ['cloudflarer2', 'r2'],
  ['postgresql', 'postgres'], ['postgres', 'postgres'], ['supabasedb', 'supabase'],
  ['postgresjs', 'postgres'], ['neon', 'postgres'],
  ['mongoose', 'mongodb'], ['mongodbdriver', 'mongodb'], ['bettersqlite3', 'sqlite'],
]);
const nameKey = (name) => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const kindKey = (kind) => storeKinds.get(nameKey(kind)) ?? nameKey(kind);

function inventory(labels, observed, complete, normalizeName = nameKey) {
  const remaining = new Set(observed.map(({ key }) => key));
  const missed = [];
  for (const label of labels) {
    const names = [label.name, ...(label.aliases ?? [])].map(normalizeName);
    const hit = observed.find(({ key, name, kinds }) => remaining.has(key)
      && names.includes(normalizeName(name)) && (!label.kind || kinds.includes(kindKey(label.kind))));
    if (hit) remaining.delete(hit.key);
    else missed.push(label.name);
  }
  const found = labels.length - missed.length;
  return { found, expected: labels.length, observed: observed.length, complete, missed,
    extra: complete ? observed.filter(({ key }) => remaining.has(key)).map(({ name }) => name) : [] };
}

function inventoryOf(nodes, type) {
  const items = [];
  for (const node of nodes) {
    if (type === 'env' && node.kind === 'endpoint' && node.meta?.endpointKind === 'env') {
      items.push(...(node.meta.vars ?? []).map(({ name }) => ({ key: name, name, kinds: [] })));
    } else if ((type === 'stores' && node.kind === 'store') || (type === 'services' && node.kind === 'service')) {
      const { storeKind, client } = node.meta ?? {};
      items.push({ key: node.id, name: node.name, kinds: [storeKind, client].filter(Boolean).map(kindKey) });
    }
  }
  return [...new Map(items.map((item) => [item.key, item])).values()];
}

function problemEvidence(problem, matches, atlas) {
  const { question, kind, where, door, table, service } = problem;
  const at = (site) => where && `${site.path}:${site.line}` === where;
  const atDoor = matches.filter((match) => match.verdict === 'open' && match.label.truth === 'open-problem'
    && (door ? match.key === doorKey(door) : match.label.where === where));
  if (kind === 'table-rule') {
    return atlas.nodes.some((node) => {
      if (node.kind !== 'type' || node.meta?.typeKind !== 'table' || table && node.name !== table) return false;
      const rules = Object.entries(node.meta.tableRules ?? {});
      const broadWrite = rules.some(([op, rule]) => op !== 'select' &&
        ['public-write', 'signed-in-all-rows'].includes(rule.kind) && (table || rule.receipt.some(at)));
      // A sheet can point to the first unconditional SELECT in a set of policies
      // that also contains an unconditional UPDATE or DELETE on the same table.
      const selectEvidence = node.meta.tableRules?.select;
      const broadChangeWithRead = selectEvidence?.kind === 'signed-in-all-rows' && selectEvidence.receipt.some(at)
        && rules.some(([op, rule]) => ['update', 'delete'].includes(op) && rule.kind === 'signed-in-all-rows');
      const oldEvidence = node.meta.rls?.enabled === false && (table || at({ path: node.path, line: node.startLine }));
      const publicRead = selectEvidence?.kind === 'public-read' && selectEvidence.receipt.some(at);
      return broadWrite || broadChangeWithRead || publicRead || oldEvidence;
    });
  }
  if (kind === 'rls-bypass-view') {
    return atlas.nodes.some((node) => (!table || table === node.name) &&
      node.meta?.exposedByViews?.some((exposure) => exposure.receipt.some(at)));
  }
  if (kind === 'privilege-escalation') {
    return atlas.nodes.some((node) => (!table || table === node.name) &&
      node.meta?.writableEntitlements?.some((finding) => finding.receipt.some(at)));
  }
  // A key sent to the browser is a trace (where it is read, where it leaves, the door);
  // the sheet may point at any line of it.
  if (question === 3) return (atlas.meta?.secretFindings ?? []).some((finding) => at(finding) || (finding.trace ?? []).some(at));
  if (question === 1 || kind === 'idor') return atDoor.length > 0;
  if (question === 5) return atDoor.some(({ found }) => found.nodes.some(({ meta }) => meta.endpointKind === 'webhook'));
  if (question === 4 && service) {
    if (atDoor.some(({ found }) => found.nodes.some(({ meta }) => meta.supabaseFunction?.effects.some((effect) =>
      effect.kind === 'paid' && nameKey(effect.target) === nameKey(service))))) return true;
    const ids = new Set(atlas.nodes.filter((node) => node.kind === 'service' && nameKey(node.name) === nameKey(service))
      .map(({ id }) => id));
    const callers = new Set(atlas.edges.filter((edge) =>
      ids.has(edge.toId) && ['reads-from', 'writes-to'].includes(edge.kind)).map(({ fromId }) => fromId));
    // A handler that reaches the service through the project's own functions calls it as
    // surely as one that calls it directly: walked back two calls, the same distance the
    // access verdict follows a handler forward.
    for (let hop = 0; hop < 2; hop++) {
      for (const edge of atlas.edges) {
        if (edge.kind === 'references' && callers.has(edge.toId)) callers.add(edge.fromId);
      }
    }
    for (const edge of atlas.edges) {
      if (edge.kind === 'exposed-by' && callers.has(edge.toId)) callers.add(edge.fromId);
    }
    return atDoor.some(({ found }) => found.nodes.some(({ id }) => callers.has(id)));
  }
  return false;
}

/** The six questions' ids, in the sheets' 1–6 order (see corpus/SCHEMA.md). */
const QUESTION_IDS = ['strangers', 'other-users', 'secrets', 'bill', 'webhooks', 'data-goes'];
const tableKey = (name) => String(name ?? '').toLowerCase().split('.').pop();

/**
 * Whether one real problem is on the report: a `problem` item listed under the sheet's
 * question (as its main question or one it is also listed under) that is about the
 * sheet's door, the sheet's table, or has the sheet's line among its receipts.
 */
function problemOnReport(problem, matches, atlas, items) {
  const question = QUESTION_IDS[problem.question - 1];
  const doorNodes = new Set(matches
    .filter((match) => match.found && match.label.truth === 'open-problem'
      && (problem.door ? match.key === doorKey(problem.door) : problem.where && match.label.where === problem.where))
    .flatMap((match) => match.found.nodes.map(({ id }) => id)));
  const nodeName = new Map(atlas.nodes.filter((node) => node.id).map((node) => [node.id, node]));
  return items.some((item) => {
    if (item.kind !== 'problem' || ![item.question, ...(item.also ?? [])].includes(question)) return false;
    if (item.nodeId && doorNodes.has(item.nodeId)) return true;
    const node = item.nodeId ? nodeName.get(item.nodeId) : null;
    if (problem.table && node?.kind === 'type' && tableKey(node.name) === tableKey(problem.table)) return true;
    return Boolean(problem.where) && item.receipt.some((r) => `${r.path}:${r.line}` === problem.where);
  });
}

/**
 * Report problems that point at something the sheet says is fine: a door labelled
 * checked or public-ok, or a table whose rules are owner-only or service-only (or only
 * public-read, when the report claims more). Each one is a false red on the report.
 */
function reportFalseReds(sheet, matches, atlas, items) {
  const fine = new Map();
  for (const match of matches) {
    if (!match.found || !['checked', 'public-ok'].includes(match.label.truth)) continue;
    for (const node of match.found.nodes) fine.set(node.id, `${match.label.method} ${match.label.route} (${match.label.truth})`);
  }
  const nodes = new Map(atlas.nodes.filter((node) => node.id).map((node) => [node.id, node]));
  const out = [];
  for (const item of items) {
    if (item.kind !== 'problem' || !item.nodeId) continue;
    if (fine.has(item.nodeId)) { out.push({ id: item.id, label: fine.get(item.nodeId) }); continue; }
    const node = nodes.get(item.nodeId);
    if (node?.kind !== 'type') continue;
    const label = (sheet.tables ?? []).find((table) => tableKey(table.name) === tableKey(node.name));
    if (!label) continue;
    const named = (sheet.realProblems ?? []).some((problem) => tableKey(problem.table) === tableKey(node.name)
      || item.receipt.some((r) => `${r.path}:${r.line}` === problem.where));
    if (['owner-only', 'service-only'].includes(label.truth) || (label.truth === 'public-read' && !named)) {
      out.push({ id: item.id, label: `table ${label.name} (${label.truth})` });
    }
  }
  return out;
}

/**
 * Scores one atlas against its sheet, retaining individual disagreements so the totals can be checked.
 * With `report` (`{ items, lookAtThis }` — every report item, and the ids under "look at
 * this"), it also scores what the person reading the report sees.
 */
export function scoreAtlas(sheet, atlas, report = null) {
  const keys = sheet.doors.map(doorKey);
  if (new Set(keys).size !== keys.length) throw new Error(`${sheet.id}: duplicate labelled doors`);
  const { matches, remaining } = matchDoors(sheet.doors, observedDoors(atlas.nodes));
  const counts = Object.fromEntries(metrics.map((key) => [key, 0]));
  counts.labelled = sheet.doors.length;
  counts.extra = sheet.complete ? remaining.length : 0;
  for (const match of matches) {
    const { label, found, differentPath } = match;
    const expected = truthVerdicts[label.truth];
    if (!expected) throw new Error(`${sheet.id}: unrecognized truth ${label.truth}`);
    if (!found) {
      counts.missed++;
      continue;
    }
    const foundVerdicts = new Set(found.nodes.map(({ meta }) => verdictOf(meta)));
    match.verdict = foundVerdicts.size === 1 ? [...foundVerdicts][0] : 'unknown';
    if (differentPath) counts.differentPath++;
    if (match.verdict === expected) counts.correct++;
    else if (match.verdict === 'unknown') counts.unknown++;
    else if (match.verdict === 'open') counts.falseRed++;
    else if (expected === 'open') counts.falseGreen++;
    else counts.other++;
  }
  const details = Object.fromEntries(inventories.map((type) => {
    const labels = (sheet[type] ?? []).map((label) => typeof label === 'string' ? { name: label } : label);
    const complete = Array.isArray(sheet[type]) && sheet.inventoryComplete?.[type] !== false;
    return [type, inventory(labels, inventoryOf(atlas.nodes, type), complete, type === 'env' ? (name) => name : nameKey)];
  }));
  const problems = (sheet.realProblems ?? []).map((problem) => ({
    ...problem, found: problemEvidence(problem, matches, atlas),
    ...(report ? { onReport: problemOnReport(problem, matches, atlas, report.items) } : {}),
  }));
  const onReport = report ? {
    found: problems.filter(({ onReport: on }) => on).length,
    falseRed: reportFalseReds(sheet, matches, atlas, report.items),
    lookWithoutReceipt: report.items.filter((item) => report.lookAtThis.includes(item.id) && !item.receipt.length).map(({ id }) => id),
  } : null;
  return {
    id: sheet.id, stack: sheet.stack, scope: sheet.scope, toolVersion: atlas.meta?.toolVersion,
    complete: sheet.complete, counts, ...details,
    unknownRate: rate(counts.unknown, counts.labelled - counts.missed),
    problems: { found: problems.filter(({ found }) => found).length, expected: problems.length, details: problems },
    report: onReport,
    doors: matches.map(({ label, found, verdict, differentPath }) => ({
      ...label, verdict: verdict ?? null, foundRoute: found?.route ?? null, differentPath,
    })),
    extraDoors: sheet.complete ? remaining.map(({ method, route }) => ({ method, route })) : [],
  };
}

const rate = (found, total) => total === 0 ? null : found / total;

function summarize(repos) {
  const sum = (read) => repos.reduce((total, repo) => total + read(repo), 0);
  const counts = Object.fromEntries(metrics.map((key) => [key, sum((repo) => repo.counts[key])]));
  const totals = {
    counts, unknownRate: rate(counts.unknown, counts.labelled - counts.missed),
    problems: { found: sum((repo) => repo.problems.found), expected: sum((repo) => repo.problems.expected) },
    report: {
      found: sum((repo) => repo.report?.found ?? 0),
      falseRed: sum((repo) => repo.report?.falseRed.length ?? 0),
      lookWithoutReceipt: sum((repo) => repo.report?.lookWithoutReceipt.length ?? 0),
    },
  };
  for (const type of inventories) {
    const scored = repos.filter((repo) => repo[type].complete);
    totals[type] = {
      found: sum((repo) => repo[type].found), expected: sum((repo) => repo[type].expected),
      precisionFound: scored.reduce((total, repo) => total + repo[type].found, 0),
      observed: scored.reduce((total, repo) => total + repo[type].observed, 0),
    };
  }
  return totals;
}

function withRates(result) {
  for (const type of inventories) {
    const item = result[type];
    item.recall = rate(item.found, item.expected);
    item.precision = item.complete === false ? null : rate(item.precisionFound ?? item.found, item.observed);
  }
  return result;
}

function report({ repos, totals, passed }) {
  const columns = ['Repo', 'Labels', 'Correct', 'False red', 'False green', "Couldn't tell", 'Other',
    'Missed', 'Different path', 'Extra', 'Stores R/P', 'Services R/P', 'Env R/P', 'Problems (raw)', 'On the report', 'Report false red'];
  const pct = (value) => value === null ? '—' : `${(100 * value).toFixed(1)}%`;
  const row = (id, score) => [
    id, ...metrics.map((key) => key === 'unknown' ? `${score.counts.unknown} (${pct(score.unknownRate)})`
      : key === 'extra' && score.complete === false ? '—' : score.counts[key]),
    ...inventories.map((type) => `${pct(score[type].recall)} / ${pct(score[type].precision)}`),
    `${score.problems.found}/${score.problems.expected}`,
    score.report ? `${score.report.found}/${score.problems.expected}` : '—',
    score.report ? (typeof score.report.falseRed === 'number' ? score.report.falseRed : score.report.falseRed.length) : '—',
  ];
  const rows = [columns, columns.map(() => '---'), ...repos.map((repo) => row(repo.id, repo)), row('**Total**', totals)];
  console.log(rows.map((cells) => `| ${cells.join(' | ')} |`).join('\n'));
  for (const repo of repos) {
    for (const door of repo.doors.filter(({ differentPath }) => differentPath)) {
      console.log(`\n${repo.id} ${door.method} ${door.route} — found under a different path (${door.foundRoute})`);
    }
  }
  for (const repo of repos) {
    for (const problem of repo.problems.details.filter((p) => p.found && p.onReport === false)) {
      console.log(`\n${repo.id}: question ${problem.question} ${problem.kind} is in the atlas but not on the report${problem.where ? ` (${problem.where})` : ''}`);
    }
    for (const red of repo.report?.falseRed ?? []) console.log(`\n${repo.id}: report false red — ${red.id} points at ${red.label}`);
    for (const id of repo.report?.lookWithoutReceipt ?? []) console.log(`\n${repo.id}: "look at this" item without a receipt — ${id}`);
  }
  console.log(`\nAccess gates ${passed ? 'pass' : 'fail'} (zero false reds and zero false greens in the atlas and on the report, and a receipt on every "look at this").`);
}

function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options }).trim();
}

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

function ensureOutside(dir) {
  const relative = path.relative(realpathSync(root), dir);
  if (!relative || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..')) {
    throw new Error('The corpus cache must be outside the App Atlas checkout.');
  }
}

function outsideCache() {
  let dir = path.resolve(process.env.APP_ATLAS_CORPUS_CACHE || path.join(homedir(), '.cache', 'app-atlas-corpus'));
  const suffix = [];
  while (!existsSync(dir)) {
    suffix.unshift(path.basename(dir));
    dir = path.dirname(dir);
  }
  const cache = path.join(realpathSync(dir), ...suffix);
  ensureOutside(cache);
  mkdirSync(cache, { recursive: true });
  return cache;
}

function cachedRepo(repo, cache) {
  if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+(?:\.git)?$/.test(repo.url)
    || !/^[a-f0-9]{40}$/.test(repo.sha)) throw new Error('Expected a GitHub URL and a full pinned SHA.');
  const folder = path.join(cache, `${repo.id}-${repo.sha}`);
  if (!existsSync(folder)) {
    const staging = mkdtempSync(path.join(cache, 'fetch-'));
    try {
      run('git', ['init', '--bare', staging]);
      run('git', ['-C', staging, 'fetch', '--depth=1', repo.url, `${repo.sha}:refs/heads/corpus`]);
      try {
        renameSync(staging, folder);
      } catch (error) {
        if (!existsSync(folder)) throw error;
      }
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
  if (run('git', ['-C', folder, 'rev-parse', 'refs/heads/corpus']) !== repo.sha) {
    throw new Error('The cached revision does not match the pinned SHA.');
  }
  return folder;
}

/** The report items a reader would see for one atlas, for `scoreAtlas`. */
function reportOf(atlas, buildReport, prefix = null) {
  const report = buildReport(atlas);
  const seen = new Map();
  for (const question of report.questions) for (const item of question.items) seen.set(item.id, item);
  const rebase = (item) => prefix === null ? item : {
    ...item, id: `${prefix}:${item.id}`, nodeId: item.nodeId ? `${prefix}:${item.nodeId}` : null,
    receipt: item.receipt.map((r) => ({ ...r, path: path.posix.join(prefix, r.path) })),
  };
  return { items: [...seen.values()].map(rebase), lookAtThis: report.lookAtThis.map((id) => prefix === null ? id : `${prefix}:${id}`) };
}

function scoreRepo(repo, sheet, cache, cli, buildReport) {
  const runDir = mkdtempSync(path.join(cache, 'run-'));
  try {
    const dir = path.join(runDir, 'project');
    if (repo.source === 'github') {
      run('git', ['clone', '--shared', '--branch', 'corpus', cachedRepo(repo, cache), dir]);
    } else {
      // v0.31 can edit .gitignore. Analyze a disposable copy of the working files.
      const original = realpathSync(path.resolve(repo.manifestDir, repo.path));
      const relative = path.relative(original, runDir);
      if (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..') {
        throw new Error('The cache must also be outside the private project.');
      }
      cpSync(original, dir, {
        recursive: true, verbatimSymlinks: true,
        filter: (file) => !['.git', '.app-atlas', 'node_modules'].includes(path.basename(file)),
      });
    }
    const out = path.join(runDir, 'atlas.json');
    const output = run(process.execPath, [cli, 'analyze', dir, '--no-ai', '--json', out, ...(repo.scope ? ['--scope', repo.scope] : [])]);
    const scopeFile = path.join(dir, '.app-atlas', 'scopes.json');
    if (!existsSync(scopeFile)) {
      const atlas = readJson(out);
      // One app of a monorepo (`scope`) writes its paths from the app's folder, while the
      // sheet's lines are from the repo root: rebase the evidence a sheet line is matched
      // against (secret findings and report receipts), and nothing else — ids stay as they are.
      const prefix = path.relative(realpathSync(dir), realpathSync(atlas.meta.root)).split(path.sep).join('/');
      if (!prefix || prefix.startsWith('..')) return withRates(scoreAtlas(sheet, atlas, reportOf(atlas, buildReport)));
      const report = reportOf(atlas, buildReport);
      const rebase = (site) => ({ ...site, path: path.posix.join(prefix, site.path) });
      const scoped = { ...atlas, meta: { ...atlas.meta, secretFindings: (atlas.meta.secretFindings ?? [])
        .map((finding) => ({ ...rebase(finding), ...(finding.trace ? { trace: finding.trace.map(rebase) } : {}) })) } };
      report.items = report.items.map((item) => ({ ...item, receipt: item.receipt.map(rebase) }));
      return withRates(scoreAtlas(sheet, scoped, report));
    }
    if (repo.scope) throw new Error('The scope matches multiple packages. Use a unique scope ID.');
    if (/^\s*! /m.test(output)) throw new Error('App Atlas reported a workspace package analysis failure.');
    const scopes = readJson(scopeFile).scopes;
    const reports = scopes.map((scope) => reportOf(readJson(path.join(dir, scope.dir, '.app-atlas', 'atlas.json')), buildReport, scope.dir));
    const report = { items: reports.flatMap((r) => r.items), lookAtThis: reports.flatMap((r) => r.lookAtThis) };
    return withRates(scoreAtlas(sheet, readWorkspaceAtlas(dir, scopes), report));
  } finally {
    rmSync(runDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

function readWorkspaceAtlas(dir, scopes) {
  const combined = { nodes: [], edges: [] };
  for (const scope of scopes) {
    const scopeDir = path.resolve(dir, scope.dir);
    const relative = path.relative(dir, scopeDir);
    if (path.isAbsolute(relative) || relative.split(path.sep)[0] === '..') {
      throw new Error(`Workspace package is outside the checkout: ${scope.id}`);
    }
    const atlas = readJson(path.join(scopeDir, '.app-atlas', 'atlas.json'));
    const id = (nodeId) => `${scope.dir}:${nodeId}`;
    const rebase = (file) => file ? path.posix.join(scope.dir, file) : file;
    const rebaseSite = (site) => ({ ...site, path: rebase(site.path) });
    combined.meta ??= { ...atlas.meta, secretFindings: [] };
    combined.meta.secretFindings.push(...(atlas.meta.secretFindings ?? [])
      .map((finding) => ({ ...rebaseSite(finding), ...(finding.trace ? { trace: finding.trace.map(rebaseSite) } : {}) })));
    for (const node of atlas.nodes) {
      const meta = { ...node.meta };
      if (meta.sites) meta.sites = meta.sites.map(rebaseSite);
      if (meta.tableRules) meta.tableRules = Object.fromEntries(Object.entries(meta.tableRules)
        .map(([operation, rule]) => [operation, { ...rule, receipt: rule.receipt.map(rebaseSite) }]));
      if (meta.writableEntitlements) meta.writableEntitlements = meta.writableEntitlements
        .map((finding) => ({ ...finding, receipt: finding.receipt.map(rebaseSite) }));
      combined.nodes.push({ ...node, id: id(node.id), path: rebase(node.path), meta });
    }
    for (const edge of atlas.edges) {
      combined.edges.push({ ...edge, fromId: id(edge.fromId), toId: id(edge.toId) });
    }
  }
  return combined;
}

function entries(dir, privateCorpus) {
  return readJson(path.join(dir, 'manifest.json')).repos.map((repo) => {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(repo.id)) throw new Error(`Invalid corpus id: ${repo.id}`);
    if (repo.source !== 'github' && !(privateCorpus && repo.source === 'local' && repo.path)) {
      throw new Error(`${repo.id}: local paths are supported only in the private corpus.`);
    }
    return { ...repo, manifestDir: dir, privateCorpus };
  });
}

async function main() {
  const { values } = parseArgs({
    options: { json: { type: 'boolean' }, only: { type: 'string' }, gate: { type: 'boolean' } },
  });
  const cli = path.join(root, 'dist', 'node', 'cli.js');
  if (!existsSync(cli)) throw new Error('Run npm run build before running the corpus.');
  const { buildReport } = await import(pathToFileURL(path.join(root, 'dist', 'node', 'index.js')).href);
  const entriesToRun = entries(path.join(root, 'corpus'), false);
  if (process.env.APP_ATLAS_PRIVATE_CORPUS) {
    entriesToRun.push(...entries(path.resolve(process.env.APP_ATLAS_PRIVATE_CORPUS), true));
  }
  if (new Set(entriesToRun.map(({ id }) => id)).size !== entriesToRun.length) {
    throw new Error('Corpus IDs must be unique across manifests.');
  }
  const selected = values.only === undefined ? entriesToRun : entriesToRun.filter(({ id }) => id === values.only);
  if (selected.length === 0) throw new Error(values.only ? `No corpus repo named ${values.only}.` : 'The corpus is empty.');

  const cache = outsideCache();
  const repos = [];
  const errors = [];
  for (const repo of selected) {
    try {
      const sheet = readJson(path.join(repo.manifestDir, 'answers', `${repo.id}.json`));
      if (sheet.id !== repo.id || sheet.scope !== repo.scope || sheet.stack !== repo.stack || typeof sheet.complete !== 'boolean') {
        throw new Error('The answer sheet must agree with the manifest on id, scope and stack and declare completeness.');
      }
      repos.push(scoreRepo(repo, sheet, cache, cli, buildReport));
    } catch (error) {
      const message = repo.privateCorpus ? 'Private corpus analysis failed. Check the sheet, path and scope.' : error.message;
      errors.push({ id: repo.id, message });
      console.error(`${repo.id}: ${message}`);
    }
  }
  const totals = withRates(summarize(repos));
  const passed = errors.length === 0 && totals.counts.falseRed === 0 && totals.counts.falseGreen === 0
    && totals.report.falseRed === 0 && totals.report.lookWithoutReceipt === 0;
  const result = { repos, totals, passed, errors };
  if (values.json) console.log(JSON.stringify(result, null, 2));
  else report(result);
  if (errors.length || (values.gate && !passed)) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
