/**
 * @fileoverview Finds secret keys that reach the browser or the repo, without storing
 * their values in the atlas: a secret named in browser code, a key's value committed to
 * source, and — through `credential-flows.ts` — a credential the server hands to the
 * browser while the app runs (a door's response, a client component's props).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ts } from 'ts-morph';
import { secretEntry, splitSecretEntry, type IntentFile } from '../model/access.js';
import { credentialSpans, credentialValues } from '../model/credentials.js';
import { doorTitle } from '../model/report.js';
import { credentialLines, protectAtlasSource } from '../model/source-disclosure.js';
import type { Atlas, AtlasNode, EndpointMeta, SecretFinding } from '../model/types.js';
import { readCredentialFlows, resolveFrom, type FlowDoor } from './credential-flows.js';
import { experimentalLanguage, type ProjectInfo } from './project.js';

const JS = /\.[cm]?[jt]sx?$/i;
const SOURCE = /\.(?:[cm]?[jt]sx?|pyi?|go|cs|rs|sql|vue|svelte|astro|html?|rb|php|java|kts?|swift|sh|bash|exs?|lua|dart|cpp|cc|c|h|hpp|scala|toml|json|ya?ml)$/i;
const SERVER = /(?:^|\/)(?:api|server|supabase\/functions|node_modules|\.next|vendor)(?:\/|$)|(?:^|\/)(?:next|vite|vitest)\.config\.|\.server\./i;
const PAID = /(?:^|_)(?:OPEN_?AI|ANTHROPIC|CLAUDE|STRIPE|ELEVEN_?LABS|PERPLEXITY|LOVABLE|REPLICATE|MIDJOURNEY|STABILITY|DEEPGRAM|ASSEMBLYAI|COHERE|RESEND|SENDGRID|TWILIO|GEMINI|MISTRAL|GROQ|FAL|RUNWAY|HUGGINGFACE|DEEPSEEK|XAI|OPENROUTER)(?:_|$)/i;
const NAME = /^[A-Za-z_$][\w$.-]*$/;

interface ParsedSource {
  path: string;
  source: ts.SourceFile;
  imports: string[];
  client: boolean;
  /** Starts with `'use server'`: its exports are server actions. */
  useServer: boolean;
  server: boolean;
}

function read(root: string, file: string): string | undefined {
  try {
    const stat = fs.lstatSync(path.join(root, file));
    if (!stat.isFile() || stat.size > 2_000_000) return undefined;
    return fs.readFileSync(path.join(root, file), 'utf8');
  } catch {
    return undefined;
  }
}

function committedFiles(root: string): Set<string> {
  try {
    return new Set(execFileSync('git', ['ls-tree', '-rz', '--name-only', 'HEAD', '--', '.'],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\0').filter(Boolean));
  } catch {
    return new Set();
  }
}

function parse(file: string, body: string): ParsedSource {
  const source = ts.createSourceFile(file, body, ts.ScriptTarget.Latest, true);
  const imports: string[] = [];
  const directives = new Set<string>();
  let prologue = true;
  for (const statement of source.statements) {
    if (prologue && ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression)) {
      directives.add(statement.expression.text);
    } else prologue = false;
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && !statement.importClause?.isTypeOnly ||
        ts.isExportDeclaration(statement) && !statement.isTypeOnly && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
      imports.push((statement.moduleSpecifier as ts.StringLiteral).text);
    }
  }
  return { path: file, source, imports, client: directives.has('use client'), useServer: directives.has('use server'),
    server: directives.has('use server') || imports.includes('server-only') || SERVER.test(file) };
}

function browserModules(files: Map<string, ParsedSource>, project: ProjectInfo): Set<string> {
  const queue = [...files.values()].filter(({ client }) => client).map(({ path }) => path);
  const html = read(project.root, 'index.html') ?? '';
  for (const tag of html.matchAll(/<script\b[^>]*>/gi)) {
    if (!/\btype\s*=\s*["']module["']/i.test(tag[0])) continue;
    const entry = /\bsrc\s*=\s*["']((?:\/|\.\/)[^"']+)["']/i.exec(tag[0])?.[1];
    if (entry) queue.push(path.posix.normalize(entry.replace(/^\//, '')));
  }
  const visible = new Set<string>();
  for (const file of queue) {
    const parsed = files.get(file);
    if (!parsed || parsed.server || visible.has(file)) continue;
    visible.add(file);
    for (const spec of parsed.imports) {
      const base = spec.startsWith('@/') ? `src/${spec.slice(2)}` : spec.startsWith('.')
        ? path.posix.join(path.posix.dirname(file), spec) : null;
      if (!base) continue;
      const ext = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs'];
      const hit = [base, ...ext.map((suffix) => base + suffix), ...ext.map((suffix) => `${base}/index${suffix}`)]
        .find((candidate) => files.has(candidate));
      if (hit) queue.push(hit);
    }
  }
  return visible;
}

function secretEnv(name: string): boolean {
  const bare = name.replace(/^(?:NEXT_PUBLIC_|VITE_)/i, '');
  if (/^(?:SUPABASE_SERVICE_ROLE(?:_KEY)?|SERVICE_ROLE)$/i.test(bare)) return true;
  if (/(?:^|_)(?:ANON|PUBLISHABLE|PUBLIC)(?:_|$)/i.test(bare)) return false;
  return /(?:^|_)(?:SECRET|SERVICE|PRIVATE)(?:_|$)/i.test(bare) ||
    (/(?:^|_)(?:API_?)?KEY(?:_|$)/i.test(bare) && PAID.test(bare));
}

function envReference(node: ts.Node, source: ts.SourceFile): { name: string; vite: boolean } | undefined {
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    const receiver = node.expression.getText(source);
    if (receiver === 'process.env' || receiver === 'import.meta.env') {
      const name = ts.isPropertyAccessExpression(node) ? node.name.text
        : ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : undefined;
      if (name) return { name, vite: receiver === 'import.meta.env' };
    }
  }
  if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && ts.isVariableDeclaration(node.parent.parent)) {
    const receiver = node.parent.parent.initializer?.getText(source);
    const key = node.propertyName ?? node.name;
    if ((receiver === 'process.env' || receiver === 'import.meta.env') &&
        (ts.isIdentifier(key) || ts.isStringLiteralLike(key))) return { name: key.text, vite: receiver === 'import.meta.env' };
  }
  return undefined;
}

function jwtRole(value: string): string | undefined {
  if (!value.startsWith('eyJ')) return undefined;
  try {
    const [header, payload] = value.split('.');
    const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    if (typeof decode(header).alg !== 'string') return undefined;
    const claims = decode(payload);
    return claims?.iss === 'supabase' ? claims.role : undefined;
  } catch {
    return undefined;
  }
}

function stringLabel(node: ts.Node, value: string): string {
  const owner = node.parent;
  let declaration = owner;
  while (declaration && (ts.isBinaryExpression(declaration) || ts.isParenthesizedExpression(declaration))) {
    declaration = declaration.parent;
  }
  const key = declaration && ((ts.isVariableDeclaration(declaration) || ts.isPropertyAssignment(declaration) ||
    ts.isPropertyDeclaration(declaration)) ? declaration.name : undefined);
  if (key && (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && NAME.test(key.text) && credentialValues(key.text).length === 0) {
    return key.text;
  }
  return value.startsWith('eyJ') ? 'JWT literal' : value.startsWith('sk') ? 'API key literal' : 'Signing secret literal';
}

/**
 * Collects locations for secret findings, respecting the experimental language setting.
 * The literal values stay in memory for removing them from other atlas text.
 *
 * `doors` (from `flowDoors`) lets a credential sent to the browser be tied to the door
 * that sends it; without them every such finding is a couldn't-tell.
 */
export function readSecretFindings(project: ProjectInfo, allLanguages = true, doors: FlowDoor[] = []): {
  findings: SecretFinding[];
  redact: (atlas: Atlas) => void;
  legacyPublicJwt: boolean;
} {
  const committed = committedFiles(project.root);
  const paths = new Set([...project.files.map((file) => file.relPath), ...committed]);
  const files = new Map<string, ParsedSource>();
  const findings: SecretFinding[] = [];
  const secrets = new Set<string>();
  const hidden: Pick<SecretFinding, 'path' | 'line'>[] = [];
  const inspectSource = (file: string, text: string) => {
    const spans = credentialSpans(text);
    for (const line of credentialLines(text, spans)) hidden.push({ path: file, line });
    for (const { value } of spans) {
      if (value.length >= 12 && jwtRole(value) !== 'anon') secrets.add(value);
    }
  };
  let legacyPublicJwt = false;
  const record = (name: string, kind: SecretFinding['kind'], path: string, line: number): void => {
    findings.push({ name, kind, path, line });
  };
  const recordLiteral = (text: string, file: string, line: number, node?: ts.Node): void => {
    const values = credentialValues(text);
    // A high-entropy signing key may be a fallback for a named server env var
    // without having a JWT header. Require both the fallback and a secret name.
    if (node && /^[A-Za-z0-9+/_-]{32,}={0,2}$/.test(text) && /[A-Z]/.test(text) &&
        /[a-z]/.test(text) && /[0-9]/.test(text) && ts.isBinaryExpression(node.parent) &&
        node.parent.right === node && /^(?:\|\||\?\?)$/.test(node.parent.operatorToken.getText()) &&
        /\b(?:process\.env|(?:Deno|Bun)\.env\.get)\b[^\n]*(?:SECRET|SIGNING_KEY)\b/i.test(node.parent.left.getText())) {
      values.push(text);
    }
    for (const value of values) {
      if (jwtRole(value) === 'anon') {
        legacyPublicJwt = true;
        continue;
      }
      secrets.add(value);
      if (!committed.has(file)) continue;
      record(node ? stringLabel(node, value) : value.startsWith('eyJ') ? 'JWT literal' : 'API key literal',
        'source-literal', file, line);
    }
  };
  for (const file of paths) {
    if (!allLanguages && experimentalLanguage(file)) continue;
    if (/^\.env(?:\.[^/]+)?$/.test(path.posix.basename(file)) && committed.has(file)) {
      const body = read(project.root, file);
      if (body && credentialValues(body).some((value) => jwtRole(value) === 'anon')) legacyPublicJwt = true;
    } else if (JS.test(file)) {
      const body = read(project.root, file);
      if (body !== undefined) {
        inspectSource(file, body);
        files.set(file, parse(file, body));
      }
    } else if (SOURCE.test(file) && committed.has(file)) {
      const body = read(project.root, file);
      if (!body) continue;
      inspectSource(file, body);
      // Other source languages use quoted strings as well. Comments that open
      // the line are ignored, and the finding contains only the literal's kind.
      const lines = body.split('\n');
      for (const [i, line] of lines.entries()) {
        if (/^\s*(?:#|\/\/|\/\*|\*|--|<!--)/.test(line)) continue;
        for (const match of line.matchAll(/(['"`])((?:\\.|(?!\1).)*)\1/g)) recordLiteral(match[2], file, i + 1);
      }
    }
  }

  const browser = browserModules(files, project);
  const vite = project.signals.packages.has('vite') || !!read(project.root, 'index.html');
  for (const parsed of files.values()) {
    const { source, path: file, server } = parsed;
    const visit = (node: ts.Node): void => {
      const line = () => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      const env = envReference(node, source);
      if (env && /(?:^|_)SUPABASE_ANON_KEY$/.test(env.name)) legacyPublicJwt = true;
      if (ts.isCallExpression(node) && node.expression.getText(source) === 'Deno.env.get' &&
          node.arguments.some((arg) => ts.isStringLiteralLike(arg) && arg.text === 'SUPABASE_ANON_KEY')) legacyPublicJwt = true;
      if (env && !server && secretEnv(env.name) &&
          (browser.has(file) || (env.vite && /^VITE_/.test(env.name) && vite))) {
        record(env.name, 'browser-secret-reference', file, line());
      }
      if (ts.isStringLiteralLike(node)) {
        recordLiteral(node.text, file, line(), node);
        if (browser.has(file) && /^service_role$/i.test(node.text) && ts.isCallExpression(node.parent) &&
            /(?:^|\.)create(?:Browser)?Client$/.test(node.parent.expression.getText(source)) &&
            node.parent.arguments[1] === node) record('service_role', 'browser-secret-reference', file, line());
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  // Credentials the server hands to the browser at runtime. Read from the same parsed
  // files, skipping code that ships to the browser itself (that is the check above).
  const flowFiles = new Map([...files].filter(([file]) => !/(?:^|\/)(?:node_modules|\.next|vendor|dist|build)\//.test(file)));
  const sent = readCredentialFlows({
    files: flowFiles,
    browser,
    resolve: (from, spec) => resolveFrom(files, from, spec),
    secretEnv,
    doors,
  });

  return {
    findings: [...new Map(findings.map((item) => [`${item.path}:${item.line}:${item.name}`, item])).values(), ...sent]
      .sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.name.localeCompare(b.name)),
    redact(atlas) {
      Object.assign(atlas, protectAtlasSource(atlas, hidden));
      if (!secrets.size) return;
      function visit(value: unknown): unknown {
        if (typeof value === 'string') {
          let safe = value;
          for (const secret of secrets) {
            safe = safe.replaceAll(secret, '[redacted credential]');
            // Some pre-existing receipts clip source to fit in the atlas.
            for (const end of ['…', '']) {
              const start = safe.indexOf(secret.slice(0, 12));
              if (start < 0) break;
              const stop = end ? safe.indexOf(end, start) : safe.length;
              if (stop > start && secret.startsWith(safe.slice(start, stop))) {
                safe = safe.slice(0, start) + '[redacted credential]' + safe.slice(stop);
              }
            }
          }
          return safe;
        }
        if (Array.isArray(value)) return value.map(visit);
        if (value && typeof value === 'object') {
          for (const [key, item] of Object.entries(value)) (value as Record<string, unknown>)[key] = visit(item);
        }
        return value;
      }
      visit(atlas);
    },
    legacyPublicJwt,
  };
}

/**
 * The doors a credential can leave by, read off the analyzer's door nodes: each with its
 * file, line and the title the report reads it aloud by. Doors only tests declare are
 * left out, since nobody outside a test run can call them.
 */
export function flowDoors(nodes: AtlasNode[]): FlowDoor[] {
  const out: FlowDoor[] = [];
  for (const node of nodes) {
    if (node.kind !== 'endpoint' || !node.path || !node.startLine || node.zone === 'test') continue;
    const meta = node.meta as unknown as EndpointMeta;
    if (meta.declaredInTest || !['http-route', 'server-action'].includes(meta.endpointKind)) continue;
    const kind = meta.endpointKind === 'server-action' || meta.method === 'ACTION' ? 'server-action'
      : meta.method === 'PAGE' ? 'page' : 'http-route';
    out.push({ path: node.path, line: node.startLine, title: doorTitle(meta, node), kind });
  }
  return out;
}

/** The `atlas.json` entry that would approve this credential: its door (or `file:line`), `#`, its name. */
function approvalFor(finding: SecretFinding): string {
  return secretEntry(finding.door ?? `${finding.path}:${finding.line}`, finding.name);
}

/**
 * Applies the owner's `"secrets"` entries in `atlas.json` to credentials sent to the
 * browser. An entry names one door and one credential (`"GET /rotate#PARTNER_SECRET"`,
 * `"/settings page#token"`; see `secretEntry`) and says why. A matched finding keeps
 * everything it had and gains the reason, so the report can say "sent on purpose" instead
 * of raising it — and never "fixed". If the door later sends a different credential, that
 * one matches no entry and is a new problem.
 *
 * Returns a plain warning for each entry that matches nothing, so a stale one is noticed,
 * and for an entry that names a door without saying which credential (it approves nothing).
 */
export function markIntendedSecrets(findings: SecretFinding[], intent: IntentFile | null): string[] {
  const entries = Object.entries(intent?.secrets ?? {});
  const warnings: string[] = [];
  const sent = findings.filter((finding) => finding.kind === 'sent-to-browser');
  for (const [entry, reason] of entries) {
    const wanted = entry.trim();
    const { door, credential } = splitSecretEntry(wanted);
    if (!credential) {
      const names = sent.filter((finding) => (finding.door ?? `${finding.path}:${finding.line}`) === door).map(approvalFor);
      warnings.push(`${intent!.path} says ${wanted} sends a key to the browser on purpose, but doesn’t say which key, so App Atlas didn’t apply it. ` +
        (names.length ? `Name the door and the key, as in "${names[0]}".` : `Name the door and the key, as in "${secretEntry(door, 'PARTNER_SECRET')}".`));
      continue;
    }
    const matched = sent.filter((finding) => approvalFor(finding) === secretEntry(door, credential));
    for (const finding of matched) finding.intended = { reason, file: intent!.path };
    if (!matched.length) {
      warnings.push(`${intent!.path} says ${wanted} sends a key to the browser on purpose, but App Atlas found no such key sent there`);
    }
  }
  return warnings;
}

/** Stamps the public legacy JWT evidence onto Supabase doors that still use the platform gateway. */
export function markLegacySupabaseJwt(nodes: AtlasNode[], seen: boolean): void {
  if (!seen) return;
  for (const node of nodes) {
    if (node.kind === 'endpoint' && node.meta.framework === 'Supabase Edge Function') node.meta.supabaseLegacyPublicJwt = true;
  }
}
