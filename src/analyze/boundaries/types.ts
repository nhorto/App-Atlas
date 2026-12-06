/**
 * @fileoverview What a boundary detector produces, and what it is given to work with.
 *
 * Detectors never build atlas nodes. They report *findings* — "this line opens a POST
 * route at /api/users", "this line writes to the `orders` table" — and `build.ts`
 * merges the findings into nodes and edges afterwards. That split is what lets three
 * detectors independently notice the same Stripe usage without producing three Stripe
 * boxes on the map.
 */
import type { SupabaseFunctionEvidence } from '../../model/supabase-functions.js';
import type { Node, SourceFile } from 'ts-morph';
import type {
  CodeSite,
  HandlerFacts,
  RouteLimit,
  EndpointKind,
  GuardInfo,
  ServiceCategory,
  SignInKind,
  StoreKind,
} from '../../model/types.js';
import type { ProjectInfo, SourceFileRef } from '../project.js';
import type { ProjectSignals } from '../signals.js';
import type { HonoFactoryCall, HonoMount, HonoRegistration } from './hono.js';

/** A door into the app. */
export interface EndpointFinding {
  type: 'endpoint';
  endpointKind: EndpointKind;
  /** Identity of the door, unique across the app: `POST /api/users`, `queue emails`. */
  key: string;
  /** What to call it on screen. */
  name: string;
  method: string | null;
  route: string | null;
  framework: string;
  /** The handler writes data somewhere. Raises the stakes of an unprotected door. */
  writes: boolean;
  guards: GuardInfo[];
  /**
   * How often it runs, when the code declared it — `every 5 minutes` read off a
   * `PeriodicTimer`. Never set when the interval is configuration: "runs continuously"
   * is true and "every 5 minutes" would be invented.
   */
  schedule?: string;
  /** The handler is a build output rather than source somebody wrote — see EndpointMeta. */
  generatedEntry?: boolean;
  /** The handler was named in a routing table but never located — see EndpointMeta. */
  handlerUnlinked?: boolean;
  /** The code says in as many words that this door is open on purpose — see EndpointMeta. */
  declaredPublic?: boolean;
  /** Next.js serves this reserved metadata file directly or runs its function to generate it. */
  nextMetadata?: 'static' | 'function';
  /**
   * The route was registered on a router that arrived as a function parameter whose
   * type is definitionally a sub-group (`*gin.RouterGroup`), so its prefix was decided
   * by the caller (#151). Only consulted when prefix composition has already failed:
   * a composed address always wins, and a route this flag turns unresolved was already
   * showing a fragment — `POST ""` — as its whole name.
   */
  prefixFromCaller?: boolean;
  /**
   * The head of this address is not written down anywhere in this repo, and the detector
   * knows it — Strapi builds a plugin's prefix out of the directory the plugin was
   * loaded from, Rocket.Chat out of a constructor's merged options (#245). The tail is
   * still a fact, so the door is reported with an ellipsis where the head would be
   * rather than dropped or, worse, printed as though it were whole.
   *
   * Distinct from {@link prefixFromCaller}, which means "the head exists somewhere, go
   * and find it" and is only consulted once composition has already failed. This one
   * skips composition outright, because there is nothing to find.
   */
  prefixUnread?: boolean;
  site: CodeSite;
  /** The atlas node that answers this door. */
  handlerId: string | null;
  /**
   * Where the handler's code sits when it is a lambda the source never named (#99):
   * `app.MapGet("/x", () => …)`. A lambda is not a definition, so `handlerId` can only
   * say "the method that registered it" — which, in a file registering twenty routes,
   * is the same 200-line method for all twenty. The language plugin turns this span
   * into a function node named after the door, and repoints `handlerId` at it.
   */
  handlerSpan?: { startIndex: number; endIndex: number; line: number; endLine: number };
  /**
   * Type names the handler's signature mentions that this file could not resolve. A
   * FastAPI dependency alias is normally one of them and is declared a file away, so
   * `build.ts` matches these against the `auth-alias` findings.
   */
  paramTypes?: string[];
  /**
   * `handlerId` names the scope this route was *registered in*, not the function that
   * answers it (#255).
   *
   * `app.get('/metrics', metrics.requestHandler)` has a handler, and it is either a name
   * from another module or an inline arrow — and an arrow is not a node in the atlas, so
   * the best `ctx.enclosing` can offer is whatever function the registration sits inside.
   * In mastodon's streaming server that is `startServer`, ~1,300 lines holding four
   * registrations, a WebSocket handler, and an unrelated `authorizeListAccess`. Every one
   * of those four came out wearing it.
   *
   * A NestJS controller method or a Django view is the opposite case: the id *is* the
   * handler, and a check written on it is written on this door. This flag is what keeps
   * the merge from treating the two as the same evidence.
   */
  handlerIsScope?: boolean;
  /**
   * The router variable this door is registered on — `locked` in `@locked.post(…)`.
   * Whatever dependencies that router carries reach this route and no other.
   */
  routerVar?: string | null;
  /** The Hono route table and position at which the handler was added. */
  hono?: HonoRegistration;
  /** Exact request paths a Hono wildcard dispatcher accepts for this method. */
  honoDispatch?: string[];
  /**
   * The class the handler is a method of, when it is one. A class-based view injects
   * the class's dependencies into every route on it, so the check can be three classes
   * up the hierarchy and in another file.
   */
  handlerOwner?: string | null;
  /**
   * The functions the handler calls first, before it writes anything or returns — what
   * an `atlas.json` `guards` list is checked against. Names as written.
   */
  firstCalls?: string[];
  /**
   * Of those, the ones App Atlas opened (project code) and found no refusal in. An
   * `atlas.json` guard naming one of these is not counted.
   */
  firstCallsNotRefusing?: string[];
  /** Caller checks and effects proved inside a Supabase handler. */
  supabaseFunction?: SupabaseFunctionEvidence;
  /** What the handler does with the request, when it was pinned to a function of its own. */
  handlerFacts?: HandlerFacts;
  /** Rate limiters handed to the route — see EndpointMeta. */
  limits?: RouteLimit[];
}

/** A third party the app talks to. */
export interface ServiceFinding {
  type: 'service';
  name: string;
  category: ServiceCategory;
  package: string | null;
  host: string | null;
  external: boolean;
  /** The call sends data out rather than only fetching. */
  writes: boolean;
  site: CodeSite;
}

/** A read or a write against somewhere data lives. */
export interface StoreFinding {
  type: 'store';
  /** Identity of the store, so every Prisma call lands on one box. */
  key: string;
  name: string;
  client: string;
  storeKind: StoreKind;
  table: string | null;
  /**
   * `null` when the code plainly touches this store but which way the data moved is not
   * on the page — `cur.execute(sql)` with the query built elsewhere. The site is still
   * evidence; it is only the arrow that is missing, and inventing one would put a write
   * on a screen somebody reads to find out what writes.
   */
  operation: 'read' | 'write' | null;
  /**
   * The call proves a database was used but never names the client — a literal `SELECT`
   * handed to a `.execute()` reached through the project's own helper module. Folded
   * into the named store at merge time when the project has exactly one; on its own it
   * would be a second box for the same database.
   */
  generic?: boolean;
  /**
   * This finding is the *declaration* of its table — a `DbSet<Order> Orders` property —
   * rather than a use of it. The declarations are what `table-receiver` pairing (#104)
   * resolves against, and marking them beats inferring them from a null operation,
   * which a SQL statement whose direction was unreadable also has.
   */
  declares?: boolean;
  /**
   * The dotted receiver the call was written on — `_db.Orders` — when `table` is null
   * because the file that declares the tables is a different file. Matched against the
   * project's declared tables once every file has been read (#104): the same deferred
   * pairing `reach.ts` does, so it survives incremental runs, because both halves are
   * findings that persist in the slice cache.
   */
  tableReceiver?: string;
  /**
   * The finding is evidence only if `tableReceiver` resolves to a declared table.
   * `Where`, `Select` and `Add` are LINQ before they are Entity Framework: written on a
   * DbSet they are a query, written on a list they are nothing, and which one they are
   * is exactly what the pairing decides. Unresolved, the finding is dropped — never
   * kept with a null table, because that would count somebody's list as a database.
   */
  requiresTable?: boolean;
  site: CodeSite;
}

/** One read of one environment variable. */
export interface EnvFinding {
  type: 'env';
  name: string;
  /**
   * The read went through a configuration stack rather than the environment (#101) —
   * `builder.Configuration["Stripe:Key"]`, where the value may come from
   * appsettings.json, user secrets, a vault, or the environment last. The key is a
   * setting this app requires either way; the flag is what keeps it from being
   * presented as an environment variable no deployment has ever set, and what says
   * which file — settings or `.env.example` — documents it.
   */
  config?: boolean;
  /** The read uses the environment Cloudflare passes to a Worker handler. */
  worker?: boolean;
  site: CodeSite;
}

/**
 * Something that checks who is calling.
 *
 * `scope` says how far it reaches: `node` guards one handler, `file` guards everything
 * declared in the file, `matcher` guards every route matching a pattern (Next.js
 * middleware). Resolving scope to actual endpoints happens in `build.ts`, once every
 * endpoint in the project is known.
 */
export interface GuardFinding {
  type: 'guard';
  guard: GuardInfo;
  scope: 'node' | 'file' | 'matcher';
  /** Set when scope is `node`. */
  nodeId: string | null;
  /** Set when scope is `matcher`: Next.js-style path patterns. */
  matchers: string[];
  /** The Hono route table and position at which this middleware was added. */
  hono?: HonoRegistration;
  /** Exact door IDs the Hono mount walk proved this middleware reaches. */
  honoDoors?: Set<string>;
  /** Use Next.js URL matching, including exclusions and uncertain coverage of dynamic routes. */
  nextMiddleware?: boolean;
  /**
   * The router variable a matcher was written on, when it was written on one.
   *
   * `app.use(requireAuth)` and `admin.use(requireAuth)` are the same line and mean
   * different things: the first is the whole application, the second is one prefix. The
   * matcher a router-scoped check produces is relative to wherever that router is
   * mounted, and the mount is in another file — so the pattern here is a fragment until
   * the merge layer puts the address in front of it.
   */
  routerVar?: string | null;
  /**
   * Where the check was registered, for the frameworks that only run it for what comes
   * after it. Express is the whole of it: `app.use(requireAuth)` covers the routes
   * written below that line and none of the ones above, and the two things every
   * application puts above its gate are a health check and an unauthenticated webhook
   * (#201).
   *
   * Set by the Express-family `.use` reader alone. A NestJS `APP_GUARD` covers what its
   * module serves however the file is ordered, so it leaves this unset and is never
   * asked the question.
   */
  coversFrom?: { path: string; line: number };
  /**
   * The guard was found where the check is *defined*, not where somebody calls it
   * (#155). The reference walk must not carry it through a `file:` node, because for a
   * definition-site guard the file-level reference that survives every edit is the
   * import — and "this file imports a rejecting function" is exactly what remains
   * after the wiring is deleted, which is the lost-check case the diff exists to
   * catch. Call-site guards keep the file hop: `export const GET = withTeam(…)` wires
   * its check in a module-scope call, and that reference disappears with the wiring.
   */
  definitionSite?: boolean;
  /**
   * Named like a check and read to be none of one — it establishes who is calling and
   * hands them on (#237). Not a guard: the merge writes it on the door as the fact that
   * explains an empty lock column, and never as a lock.
   */
  parsesOnly?: boolean;
  /**
   * An app-wide check that lets some paths through by name — a Fastify `onRequest` hook
   * returns early for the paths in its `PUBLIC` set. The paths, read out of the code, so
   * the doors at them are told they are open on purpose rather than checked. A trailing
   * `*` means "and everything under it".
   */
  except?: string[];
  /** Where that allow-list is written, for the receipt. */
  exceptAt?: { path: string; line: number };
  /**
   * The check lets some requests through on a condition App Atlas could not read, so it
   * cannot say which doors it really covers. Those doors become "couldn't tell".
   */
  exceptUnread?: boolean;
  /**
   * Not a check App Atlas recognised at all: a `use(…)` step the project wrote that could
   * answer a request itself (see `transparentMiddleware`). It only reaches doors registered
   * after it, and those become "couldn't tell" — never checked, never red.
   */
  unreadStep?: boolean;
  /** The atlas node that implements the check, for the `protected-by` edge. */
  sourceId: string;
}

/**
 * A route registration App Atlas saw but could not read the address of —
 * `app.get(buildPath(x), handler)`. Counted so the access gate can say "I can't read how
 * this app registers routes yet" instead of reporting a handful of doors as the app.
 */
export interface RouteUnreadFinding {
  type: 'route-unread';
  framework: string;
  path: string;
  line: number;
}

/**
 * A file of this project that wraps somebody's HTTP client (item 42).
 *
 * healthchecks writes `hc/lib/curl.py`, whose own docstring calls it a "requests-like
 * interface for PycURL", and then makes all 282 of its outgoing requests through it.
 * Nothing outside that file imports an HTTP library at all, so a reader of any single
 * call site sees `curl.post(...)` and no library — and the boundary view said the app
 * talks to one company, email, for a product whose entire purpose is notifying eleven
 * others.
 */
export interface HttpWrapperFinding {
  type: 'http-wrapper';
  /** The file doing the wrapping. */
  path: string;
  /** The request-making names it exposes: `get`, `post`, `request`. */
  names: string[];
}

/**
 * A call to a module of this project that looks like a request, with an address.
 *
 * Reported without deciding whether the module is an HTTP client, because that is a
 * fact about the other file. `build.ts` pairs it with the `http-wrapper` that answers
 * to the same path; unpaired, it says nothing at all.
 */
export interface WrapperUrlCallFinding {
  type: 'wrapper-url-call';
  /** The imported module, resolved to a file in this project. */
  modulePath: string;
  /** The function called on it. */
  name: string;
  url: string;
  writes: boolean;
  site: CodeSite;
}

/**
 * A decorator written on a function that some routing table elsewhere names (#44).
 *
 * Django keeps the address in `urls.py` and the lock in `views.py`, and neither file
 * mentions the other's half: `path("checks/", views.checks)` says nothing about
 * `@login_required`, and `@login_required` says nothing about an address. Every other
 * detector in this file can answer from one file; this one cannot, so it reports the
 * half it can see and `build.ts` joins them by the handler's node id.
 *
 * `guard` is filled only for decorators this tool knows by name. Anything else travels
 * as a bare name and becomes a check only if the project defines something by that name
 * that turns callers away with a 401 — the same test a FastAPI dependency has to pass.
 */
export interface HandlerDecoratorFinding {
  type: 'handler-decorator';
  /** The atlas node of the decorated function. */
  nodeId: string;
  /** The decorator's last segment: `login_required`, `authorize`. */
  name: string;
  guard: GuardInfo | null;
}

/**
 * A handler whose auth is configured somewhere this reader has not read (#178).
 *
 * The counterpart of the finding above, and it exists because linking a door to its
 * handler is only worth doing if the silence that follows can be trusted. A DRF view
 * with no `permission_classes` is not an open door: DRF has a project-wide
 * `DEFAULT_PERMISSION_CLASSES` and the class simply did not override it. Following the
 * URLconf to that class and then reporting "no auth check we can see" would turn a
 * blind spot into a claim about the application — the one error this screen cannot
 * afford.
 *
 * Only heeded when the door ends the merge with no check from any other source, so a
 * ViewSet locked by its router or its mount keeps the lock it earned.
 */
export interface HandlerBlindFinding {
  type: 'handler-blind';
  /** The atlas node of the handler — a class, for every case this covers so far. */
  nodeId: string;
  /** Shown to the reader in place of a verdict. */
  why: string;
}

/**
 * A call into an auth library's own sign-in, sign-up, sign-out or password-reset
 * routine.
 *
 * The opposite of a guard, and reported for the opposite reason. A handler that hands
 * out sessions cannot demand one first, so this is the fact that *explains* an
 * unchecked door — see `model/exposure.ts`, which decides what to do with it.
 *
 * Recorded against the node the call sits in rather than against any door, because the
 * detector reading one file has no idea which doors that function answers. Whether the
 * function turns out to be a handler is settled later, once every endpoint is known.
 */
export interface SignInCallFinding {
  type: 'sign-in-call';
  /** The auth provider whose API it is: Supabase, NextAuth, Clerk… */
  provider: string;
  what: SignInKind;
  /** The call as written, so a reader can go to the line and check. */
  call: string;
  /** The atlas node the call sits in — a function, when it is inside one. */
  nodeId: string;
  site: CodeSite;
}

/**
 * Evidence that this file handles a webhook: a signature being verified. Promotes
 * whatever route the file declares from "route" to "webhook".
 */
export interface WebhookFinding {
  type: 'webhook';
  provider: string;
  site: CodeSite;
}

/**
 * A configured SDK client this file builds and hands to the rest of the app.
 *
 * On its own it says only that the app integrates something. Its real job is to be
 * the other half of a `wrapper-call`: `lib/stripe.ts` is where `new Stripe(...)` is
 * written, and every actual charge is written somewhere else.
 */
export interface ClientExportFinding {
  type: 'client-export';
  /** The name the module exports it under. */
  exportName: string;
  /** The package the client came from: `stripe`, `resend`, `openai`. */
  package: string;
  site: CodeSite;
}

/**
 * A call on a name that came from this repo's own code, so whatever is on the other
 * end of it is a file away. Recorded as a question rather than an answer; `build.ts`
 * resolves it against the `client-export` findings once every file has been read.
 */
export interface WrapperCallFinding {
  type: 'wrapper-call';
  /** The name as the exporting module declared it, so an alias still matches. */
  exportName: string;
  /** The specifier as written: `@/lib/stripe`, `./stripe`. */
  module: string;
  /** The whole dotted call, for deciding whether data is being sent. */
  dotted: string;
  site: CodeSite;
}

/**
 * A function that hands one of its parameters to an HTTP call (#89).
 *
 * Half an answer on its own — it says a request goes out through here and nothing
 * about where. The call site holds the other half, and `reach.ts` pairs them.
 */
export interface UrlSinkFinding {
  type: 'url-sink';
  /** The name the module exports it under, so an alias at the call site still matches. */
  exportName: string;
  /** Which parameter reaches the call. */
  paramIndex: number;
  /** Whether the request sends data rather than only reading. */
  writes: boolean;
  site: CodeSite;
}

/**
 * A call into this repo's own code carrying a URL we could resolve to a constant.
 *
 * Deliberately not a service on its own. A URL passed to `writeFileSync` is licence
 * metadata being copied into a notices file, not a company this app talks to, and the
 * difference between the two is whether the function on the other end makes a request.
 */
export interface UrlThroughFinding {
  type: 'url-through';
  exportName: string;
  /** The specifier as written: `./net.mjs`, `@/lib/http`. */
  module: string;
  argIndex: number;
  /** The resolved URL, in full — the host is taken from it after pairing. */
  url: string;
  site: CodeSite;
}

/**
 * A function that turns unauthenticated callers away — it raises or returns a 401 or
 * a 403. Naming it in a route's dependency list is how a whole family of Python
 * frameworks spells "you must be signed in".
 *
 * Reported by the file that *defines* it; the routes that depend on it are elsewhere,
 * so the two are matched in `build.ts`.
 */
export interface AuthCheckerFinding {
  type: 'auth-checker';
  /** The function's name, which is what a dependency list will say. */
  name: string;
  guard: GuardInfo;
  /**
   * The check has a switch on it, and the switch is thrown by whoever calls it.
   *
   * ```go
   * func AuthMiddleware(auto401 bool) gin.HandlerFunc {
   *     …
   *     if auto401 { c.AbortWithStatus(http.StatusUnauthorized) }
   * ```
   *
   * The realworld example attaches that same function twice — `AuthMiddleware(false)`
   * in front of its anonymous reads, `AuthMiddleware(true)` in front of everything else
   * — so the name alone says nothing about whether a group behind it is shut. The
   * generic IR carries a nested call as its callee and drops the arguments, so the
   * value is not available to read, and both attachments arrive identical.
   *
   * Only ever a reason to say *less*. A check written straight onto a handler is still
   * a check; what this withdraws is the claim over a whole group, where one wrong
   * answer is multiplied by every door under it (#194).
   */
  switched?: boolean;
}

/**
 * A name that stands in for a dependency: `CurrentUser = Annotated[User,
 * Depends(get_current_user)]`. A route that types a parameter with it is checked, and
 * contains no check you could point at.
 *
 * Whether the dependency is really a *check* is not decided here — that depends on
 * what `get_current_user` does, which is another file's business.
 */
export interface AuthAliasFinding {
  type: 'auth-alias';
  /** The alias as written, which is what a handler's signature will say. */
  name: string;
  /** Every function handed to a `Depends(...)` inside it. */
  depends: string[];
  /**
   * What the language spells the binding with, for showing a reader where to look:
   * `Depends` in Python, `UseGuards` on a NestJS class. Defaults to `Depends`.
   */
  binds?: string;
  /**
   * For a class: what it inherits from, by name. A controller three levels down from
   * the class that declares the check says nothing about a caller anywhere in its own
   * file, and the chain is the only thing that connects them.
   */
  bases?: string[];
  path: string;
  line: number;
}

/**
 * This file builds its router by calling `routerName`. If that name turns out to be a
 * router that carries a check — `router = UserAPIRouter(prefix="/recipes")` — then
 * every route the file declares sits behind it, and not one of them says so.
 */
export interface RouterBuildFinding {
  type: 'router-build';
  /** What built it: `APIRouter`, `UserAPIRouter`. */
  routerName: string;
  /** The variable it was bound to, which is what a route decorator names. */
  varName: string;
  path: string;
  line: number;
  /** A `prefix=` was passed, whether or not we could read what it said. */
  hasPrefix?: boolean;
  /** The prefix, when it was written as a literal. */
  prefix?: string | null;
  /** The prefix, when it was written as a name we might resolve elsewhere. */
  prefixName?: string | null;
  /**
   * Names handed to a `dependencies=[Depends(…)]` on the constructor. Whether any of
   * them is a *check* is another file's fact, so they are carried as written.
   */
  dependencies?: string[];
}

/**
 * One router hung off another: `api_router.include_router(items.router, prefix="/x")`,
 * `app.use('/api', usersRouter)`.
 *
 * The route decorator in `items.py` says `/{id}`; this finding is the only record that
 * the address a customer types is `/api/v1/items/{id}`. Nothing in the file that
 * declares the route mentions the mount, so no per-file pass can ever see it.
 */
export interface RouterMountFinding {
  type: 'router-mount';
  /** Where the mount is written. */
  path: string;
  /** The variable being mounted *onto* — the parent in the chain. */
  hostVar: string;
  /**
   * Where the mounted router lives, as the importing file spelled it: slashes, no
   * extension, no `__init__`/`index`. Null when the import could not be followed.
   *
   * A **file** in Python and TypeScript, and a **directory** in Go, where an import names
   * a package and every `.go` file in that folder is the package. The merge layer tries
   * both readings, file first, so this field cannot promise which one it holds.
   *
   * Not a repo-relative path on purpose. A Python module name is relative to whichever
   * directory the app is started from, which nothing in the repo records, so the merge
   * layer matches on the tail — `app/api/routes/items` finds
   * `backend/app/api/routes/items.py`.
   */
  childModule: string | null;
  /**
   * The variable the mounted router is bound to in its own file, or null when the
   * import gave no name to match on — `export default router`. Null resolves only if
   * that file declares exactly one router.
   */
  childVar: string | null;
  /**
   * The argument as *this* file wrote it — `authRouter` in `app.use('/auth', authRouter)`
   * — where `childVar` is the name its own file gave it. Null when the mount names no
   * identifier at all (`require('./users')`).
   *
   * Kept because one `.use` call is read by two detectors, and only one of them can be
   * right about any given argument: `app.use('/auth', authRouter)` is a mount, and the
   * auth reader sees a name beginning `auth` and offers it as a check. Telling those
   * apart needs the argument's own name, and the merge layer is where the second half of
   * the evidence — whether that module builds a router — arrives.
   */
  childName?: string | null;
  /**
   * The child was *made* by this line, and carries only what its host had at the time.
   *
   * Gin, echo and their relatives copy the host's middleware into a group when `Group()`
   * runs, so a check added to the parent afterwards never reaches it. The realworld
   * example is the whole argument for reading it:
   *
   *   v1 := r.Group("/api")
   *   users.UsersRegister(v1.Group("/users"))     // made first — public, and must be
   *   v1.Use(users.AuthMiddleware(false))
   *   articles.ArticlesRegister(v1.Group("/articles"))
   *
   * Without this, composing those addresses puts `AuthMiddleware` beside
   * `POST /api/users/login` — a lock on the door that hands out the sessions, which is a
   * worse answer than the honest ellipsis it replaced (#194).
   *
   * Opt-in per emitter, because it is not true everywhere: ASGI's `add_middleware`
   * wraps the whole application whatever order it is written in, and a FastAPI router's
   * `dependencies=` belong to its constructor rather than to a sequence.
   */
  inheritsInOrder?: boolean;
  hasPrefix: boolean;
  prefix: string | null;
  prefixName: string | null;
  /**
   * The method the mount was written with, for emitters that have one. `use` and `route`
   * always count; anything else counts only if the project declares it as a mount method
   * — see {@link MountMethodFinding}. Absent on emitters where the question does not
   * arise, and absent means "already known to be a mount".
   */
  method?: string;
  /**
   * Whether a `prefixName` that resolves to nothing means *no prefix* rather than *a
   * prefix we could not read*.
   *
   * `app.use(x, router)` is two different statements depending on what `x` is, and
   * JavaScript does not say which: a string is a path, a function is middleware. So the
   * name is carried on the chance that the repo declares it as a path constant, and when
   * it does not, the mount goes back to being an unprefixed one. Without this, every
   * `app.use(sentry.errorHandler, …)` would put an unreadable segment into an address
   * that is currently correct.
   */
  prefixOnlyIfNamed?: boolean;
  /**
   * Whether this mount's prefix *replaces* the child's own rather than sitting in front
   * of it. Flask works that way — `register_blueprint(bp, url_prefix="/api")` discards
   * the `url_prefix` the blueprint was built with — where FastAPI concatenates. Getting
   * this backwards prints an address with a segment in it twice.
   */
  overridesPrefix?: boolean;
  /**
   * Names handed to a `dependencies=[Depends(…)]` on the mount itself. A check written
   * here guards every route under it and appears in none of their files — which is how
   * a large FastAPI service normally locks its API.
   */
  dependencies?: string[];
  line: number;
}

/**
 * The router left this file as an *argument* — `require('./routes')(app)`,
 * `registerRoutes(app)` — rather than as a mount (#206).
 *
 * A mount hangs a child router under a parent, and `RouterMountFinding` records where.
 * This is the other half of the same question and the commoner shape in CommonJS: the
 * app itself is handed to another module, which writes `app.get(…)` on the parameter it
 * arrived in. Nothing in that module is a mount, so the mount graph has no edge, and the
 * ordering rule has no line to compare against the gate:
 *
 *   const app = express();
 *   require('./public')(app);   // ← this line, and every route registered beneath it
 *   app.use(requireAuth);       // ← the gate
 *
 * The knowable fact is the position of *this call*. `require` runs where it is written,
 * and so does an ordinary function call, so every route the receiving module registers
 * on the router it was handed is registered at this line. Above the gate means above the
 * gate, however far down the callee's file the `.get` happens to sit.
 *
 * Deliberately not "the direction of the import", which is what #206 asked for. In ESM
 * the shape that argument rests on — `app.js` importing `routes.js`, which imports `app`
 * back — is a `ReferenceError` on the `const app` binding: the program never starts, so
 * there is no wrong answer to correct. The CJS cycle does run, and what decides it there
 * is where the `require()` call sits. So the line is the fact, and the import edge is not.
 */
export interface RouterHandoffFinding {
  type: 'router-handoff';
  /** Where the call is written. Only ever compared against a gate in this same file. */
  path: string;
  /** The router variable handed over — `app` in `require('./routes')(app)`. */
  hostVar: string;
  /**
   * The module receiving it, as this file spelled it: slashes, no extension. Matched
   * against a route's own module by tail, the same way a mount's `childModule` is,
   * because a specifier is relative to wherever it was written.
   */
  targetModule: string;
  /** The call's own line — the position every route registered inside the target inherits. */
  line: number;
  /**
   * The lines of the innermost function containing the call, or the whole file when it
   * sits at module scope.
   *
   * Comparing two line numbers only means anything when both statements run in one
   * sequence. `function wire(app) { require('./x')(app) }` written at the top of a file
   * and called from the bottom of it has the smaller line number and runs *last* — so
   * the merge asks whether the gate falls inside this span before it compares, and
   * declines when it does not. A module-scope handoff spans the file, which is the same
   * statement of the same fact: everything else in the file is in its sequence.
   */
  scope: { from: number; to: number };
}

/**
 * A check attached to a router or an app rather than to any one route on it:
 * `APIRouter(dependencies=[Depends(get_current_user)])`, or an ASGI middleware added
 * with `app.add_middleware(AuthMiddleware)`.
 *
 * Recorded against the variable it was attached to, because that variable is the root
 * of a subtree: everything mounted under it is behind the check, and nothing outside it
 * is. Whether the name really checks anything is decided in the merge, against the
 * checkers the project defines — a middleware that gzips is attached exactly the same
 * way as one that turns strangers away.
 */
export interface RouterGuardFinding {
  type: 'router-guard';
  /** The variable it was attached to: `api_router`, `app`. */
  varName: string;
  path: string;
  /** The names it hands off to. */
  names: string[];
  /** How it was attached, which is what the reader is shown. */
  how: 'config' | 'middleware';
  line: number;
}

/**
 * A check attached to addresses rather than to routes or to a router variable:
 * NestJS's `consumer.apply(AuthMiddleware).forRoutes({ path: 'articles/feed', method:
 * RequestMethod.GET })`.
 *
 * The whole of the wiring is in a module file. The controller declaring the route
 * imports nothing from it, mentions no caller, and reads as wide open — which is how a
 * real NestJS application had all twenty-one of its doors reported unprotected while
 * eleven of them were behind a JWT check.
 *
 * The name is carried as written. Whether it checks anything is decided in the merge
 * against what the project's classes actually do, because a module applies a logger the
 * same way it applies a lock.
 */
export interface PathGuardFinding {
  type: 'path-guard';
  /** The name of the thing doing the checking, resolved in the merge. */
  name: string;
  /** The address it covers, as written — before any prefix the framework adds. */
  matcher: string;
  /**
   * The one HTTP method it covers, or null for all of them. `forRoutes` takes a list,
   * and `{path: 'articles/:slug', method: DELETE}` beside a public `GET` on the same
   * address is ordinary — so each entry is its own finding rather than a set of paths
   * sharing one method.
   */
  method: string | null;
  /** Only doors this framework opened are affected, since the prefix is the framework's. */
  framework: string;
  path: string;
  line: number;
}

/**
 * A name bound to something that looks like a URL path: `API_V1_STR = "/api/v1"`.
 *
 * Only useful for turning a `prefix=SOME_NAME` back into an address, so only names
 * whose value starts with `/` are worth carrying.
 */
export interface PathConstantFinding {
  type: 'path-constant';
  name: string;
  value: string;
  path: string;
  line: number;
}

/**
 * A prefix the framework applies to every route it serves, declared once and nowhere
 * near any of them: NestJS's `app.setGlobalPrefix('api')`.
 *
 * Not a mount — there is no parent router to hang anything off — so it is carried
 * separately and applied to every door that framework opened.
 */
export interface GlobalPrefixFinding {
  type: 'global-prefix';
  /** Only doors this framework opened are affected. */
  framework: string;
  prefix: string;
  path: string;
  line: number;
}

export type BoundaryFinding =
  | EndpointFinding
  | ServiceFinding
  | StoreFinding
  | EnvFinding
  | GuardFinding
  | SignInCallFinding
  | WebhookFinding
  | ClientExportFinding
  | WrapperCallFinding
  | UrlSinkFinding
  | UrlThroughFinding
  | AuthCheckerFinding
  | AuthAliasFinding
  | RouterBuildFinding
  | RouterMountFinding
  | HonoMount
  | HonoFactoryCall
  | RouterHandoffFinding
  | RouterGuardFinding
  | HandlerDecoratorFinding
  | HandlerBlindFinding
  | HttpWrapperFinding
  | WrapperUrlCallFinding
  | PathGuardFinding
  | PathConstantFinding
  | MountMethodFinding
  | RouteHelperFinding
  | HelperRouteCallFinding
  | GlobalPrefixFinding
  | RouteUnreadFinding;

/**
 * Where one of a helper's arguments sits in the list its callers write (#229).
 *
 * Counted from the front for a plain parameter, and from the back for the
 * `args[args.length - 1]` idiom that a rest parameter forces on anyone with an optional
 * argument in the middle. NodeBB's helpers take `(...args)` and pull the controller off
 * the end precisely so the middleware array can be omitted, so both directions are
 * needed to read a single one of its 334 call sites.
 */
export type ArgPosition = { from: 'start' | 'end'; index: number };

/**
 * A function of the app's own that registers a route on the caller's behalf (#229).
 *
 * `NodeBB/NodeBB` declares almost every door through one of three of these:
 *
 *   helpers.setupPageRoute = function (...args) {
 *       const [router, name] = args;
 *       router.get(name, middlewares, helpers.tryRoute(controller));
 *       router.get(`/api${name}`, middlewares, helpers.tryRoute(controller));
 *   };
 *
 * 334 calls against 41 plain `router.get(…)` ones, so the helper *is* how that
 * application declares its interface — and every one of those doors was missing from the
 * map, `/login` and `/register` among them.
 *
 * The same shape as {@link MountMethodFinding} one level down, and recognised the same
 * way: by what the body does — it hands one of its own parameters to a route method as
 * the path — and never by the name. `setupPageRoute` is not a word this file knows.
 *
 * What it deliberately does *not* carry is the middleware the helper injects. See
 * `helperGuards` in the merge: NodeBB puts `middleware.authenticateRequest` into every
 * list it builds, and that function returns true for an anonymous caller. Reading it as
 * a check would print a lock on the login page.
 */
export interface RouteHelperFinding {
  type: 'route-helper';
  /** The name it is called by, as written: `setupPageRoute`, `helpers.setupApiRoute`. */
  name: string;
  /** Which argument is the router the route is registered on. */
  router: ArgPosition;
  /** Which argument is the path. */
  pathArg: ArgPosition;
  /**
   * The verb, when the body names one (`router.get`), or where to read it when the body
   * computes it from an argument (`router[verb](…)`, which is `setupApiRoute`).
   */
  verb: { literal: string } | { at: ArgPosition };
  /** Which argument is the handler, when the body forwards one. */
  handler: ArgPosition | null;
  /**
   * One entry per route the body registers, with `{}` where the path argument lands.
   * `setupPageRoute` yields `['{}', '/api{}']` — one call, two doors, and the second is
   * an address that appears nowhere in the calling file.
   */
  templates: string[];
  /**
   * The doors this helper opens have a head nobody wrote down (#235, #245).
   *
   * Set by the record-then-replay shape, where the collection meets a framework in
   * another method and is mounted somewhere else again — Parse Server finishes with
   * `app.use(options.mountPath, this.app)`, a deployment setting. `/users` is a tail
   * there, and printing it as an address would be a wrong answer that does not look
   * wrong.
   */
  headUnread?: boolean;
  path: string;
  line: number;
}

/**
 * A call that might be to one of the above — resolved only in the merge (#229).
 *
 * Whether `setupPageRoute('/login', …)` is a route or an unrelated function of the same
 * name is a fact from another file, so this carries the arguments and the merge decides,
 * exactly as `mount-method` does for `lazyUse`. Emitted for any call with a `/…` string
 * literal in it, which is a filter on noise rather than the check.
 */
export interface HelperRouteCallFinding {
  type: 'helper-route-call';
  /** The callee as written, matched against `RouteHelperFinding.name`. */
  callee: string;
  /** Every argument, flattened: the literal string, or `null` where it was not one. */
  args: (string | null)[];
  /** Identifier text of each argument, for finding the router and the handler. */
  names: (string | null)[];
  /**
   * Checks the *caller* passed in the argument list — not the ones the helper injects.
   * See `helperGuards`: a check written beside the door by whoever declared it is
   * ordinary evidence, and the same evidence `router.get('/x', requireAuth, h)` gives.
   */
  guards: GuardInfo[];
  framework: string;
  path: string;
  line: number;
  nodeId: string | null;
  snippet: string;
}

/**
 * A method an app assigns onto its own router that forwards to `use` — a mount wearing
 * somebody's own name (#204).
 *
 * Ghost's `core/shared/express.js` writes:
 *
 *   app.lazyUse = function lazyUse(mountPath, requireFn) {
 *       app.use(mountPath, lazyLoad(() => requireFn()));
 *   };
 *
 * Seven calls to it carry every API mount in the repo, and without this the routes under
 * them are reported at an address two segments short of the one they answer at.
 *
 * Recognised by what the body does — it passes its own first parameter to `use` as the
 * path — and never by the name. A whitelist that grew to include `lazyUse` would mount
 * whatever anybody happened to call `lazyUse`, which is how a route gets handed an
 * address nobody serves it at.
 */
export interface MountMethodFinding {
  type: 'mount-method';
  /** The method name, as called elsewhere: `lazyUse`. */
  name: string;
  path: string;
  line: number;
}

/** One import statement, flattened to the name it introduced. */
export interface ImportBinding {
  local: string;
  /** Bare package name (`@scope/pkg`) or the relative specifier as written. */
  module: string;
  /** The exported name, `default`, or `*`. */
  imported: string;
  external: boolean;
}

/** A local name bound to the result of a call or a constructor. */
export interface LocalBinding {
  local: string;
  /** `PrismaClient`, `drizzle`, `createClient`, `express`… */
  callee: string;
  /** The package the callee came from, when it was imported. */
  module: string | null;
  isNew: boolean;
}

export interface DetectorContext {
  ref: SourceFileRef;
  sf: SourceFile;
  /** Atlas id of the file being analyzed. */
  fileId: string;
  project: ProjectInfo;
  signals: ProjectSignals;
  /** Local name → what it was imported from. */
  imports: Map<string, ImportBinding>;
  /** Every module specifier this file imports, bare names only. */
  packages: Set<string>;
  /** Local name → the call or constructor it was assigned. */
  locals: Map<string, LocalBinding>;
  /** The atlas node (usually a function) a syntax node sits inside. */
  enclosing(node: Node): string;
  /**
   * The atlas node for a declaration anywhere in the project — not only in this file — or
   * null when it has none. `app.post('/notes', createNote)` needs the box for `createNote`,
   * which usually lives in a controller file next door. Only the TypeScript reader offers it.
   */
  declaredId?(node: Node): string | null;
  site(node: Node, snippet?: string): CodeSite;
  emit(finding: BoundaryFinding): void;
}

/**
 * A detector looks at one file. `fileScan` runs once per file (path conventions,
 * exported names); `visit` runs for every syntax node, so it must be cheap and bail
 * early on anything it does not recognise.
 */
export interface BoundaryDetector {
  id: string;
  /** Skip the whole detector when the project cannot possibly use it. */
  enabled(ctx: DetectorContext): boolean;
  fileScan?(ctx: DetectorContext): void;
  visit?(node: Node, ctx: DetectorContext): void;
}
