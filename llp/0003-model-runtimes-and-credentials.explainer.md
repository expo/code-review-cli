# LLP 0003: Model Runtimes, Subprocess Hardening, and Credentials

**Type:** Explainer
**Status:** Active
**Systems:** Runtime, Security
**Author:** Philippe Loulidi / Claude
**Date:** 2026-07-30
**Related:** [LLP 0001 Trust Model and Security Principles](0001-trust-model.principles.md), [LLP 0002 Review Engine Pipeline](0002-review-engine-pipeline.explainer.md), [LLP 0006 Config Schema, Loading, and Routing](0006-config-schema-loading-routing.explainer.md)

This document explains the runtime layer that turns a resolved review config into
actual model calls: which engine each agent runs on, how the two engines are kept
apart at the type and process level, how child processes are spawned and contained,
how credentials are resolved and forwarded without leaking, and how the five distinct
failure classes are told apart so a wedged pass never burns a whole run's budget.
Every load-bearing claim below was checked against the source and is tagged
[observed]; there are no `[inferred]` claims. The subsystem lives in
`src/core/opencode.ts`, `claude-code.ts`, `exec.ts`, `auth.ts`, `throttle.ts`, and
`tools.ts`.

## Two Engines, Per-Agent Dispatch

There are two model engines: OpenCode (`opencode.ts`) and the Claude Code CLI
(`claude-code.ts`). Which one an agent uses is a pure function of that agent's
resolved model id — no run-level flag, no auth-mode switch. `engineForModel` takes the
provider prefix before the first `/`: `anthropic/…` goes to the Claude Code CLI,
everything else to OpenCode ([observed] `claude-code.ts:170-174`). This exists because
OpenCode has no Anthropic subscription OAuth support, so reviews on a Claude Max/Team
plan were impossible until the CLI engine was added ([observed] commit `93aaf30` body).
The retired anthropic-via-OpenCode `x-api-key` path no longer exists.

Because engine selection is per-model, **one run can drive both engines at once** — an
`anthropic/…` reviewer and an `openai/…` reviewer in the same config each go to their
own engine, and the inference converges to a single engine automatically when every
model is identical (e.g. under `REVIEWER_MODEL`), so no run-level convergence code is
needed ([observed] `claude-code.ts:176-221` `buildEngineMap`). The engine map is built
from the run's **selected** agent subset for the reviewer roles, while the fixed roles
(cross-cutting, verifier, coordinator) stay on the full roster; a run whose selected
passes never touch Claude therefore never preflights a missing Claude CLI or token for
nothing ([observed] `claude-code.ts:185-191`).

The two engine modules would form a static import cycle: `claude-code.ts` imports
concrete helpers and constants from `opencode.ts`, and `opencode.ts` needs to reach
`claude-code.ts` to dispatch. This is resolved by an asymmetric seam. `opencode.ts`
imports only `claude-code.ts`'s **types** statically (`import type`, erased at compile
time, so no runtime edge) and reaches the Claude engine at runtime exclusively via
dynamic `import("./claude-code.js")` inside the dispatch callers
([observed] `opencode.ts:9-12`, and dynamic imports at `opencode.ts:488,754,1020`).
`resolveEngineDispatch` is the switch: it routes an agent to `opencode` or returns the
matching `ClaudeCodeHandle`, failing loudly if a mixed-run handle was assembled without
its `.claude` carrier rather than letting an `undefined` cast crash deep inside
`runClaudePrompt` ([observed] `opencode.ts:30-55`).

## OpenCode Server Lifecycle

The OpenCode engine starts an in-process server and talks to it over HTTP. Several
lifecycle choices are load-bearing.

**Port 0, not the SDK default.** The server is started on port 0 (OS-assigned free
port), not the SDK's fixed default of 4096, because a developer's own already-running
`opencode` session on 4096 would otherwise make every local run die with an opaque
`ServeError` ([observed] `opencode.ts:319-326`; commit `14b32a0`).

**The CLI and SDK are a pinned pair.** `opencode-ai` and `@opencode-ai/sdk` are one
unit — pinned exactly and bumped together ([observed] `AGENTS.md:54`). A mismatch (a
1.18.1 CLI against a 1.18.4 SDK) surfaced as a misleading `ProviderModelNotFoundError`.
The SDK spawns the server with a bare `launch("opencode")`, so `startOpencode` prepends
`ecr`'s own `node_modules/.bin` (resolved via `require.resolve("opencode-ai/package.json")`,
relative to this module and not to cwd) to `PATH` so the bundled, version-matched
binary wins over any global install ([observed] `opencode.ts:237-318`,
`bundledOpencodeBinDir`).

**Preflight the model ids once.** Every configured model is checked against the running
server's actual provider/model list before any pass runs (`assertModelsResolvable`),
failing once with a naming fix instead of reporting N indistinguishable "pass failed"
gaps after burning the budget ([observed] `opencode.ts:475-508`; `AGENTS.md:63-66`). The
error distinguishes three reasons: a model that a supplied-credential provider still
does not offer means **credential refused**, not **model not found**; a bad OAuth token
makes OpenCode silently drop the whole provider from its list, so without this every id
reports "model not found" and nothing mentions credentials ([observed]
`opencode.ts:337-348` `UnknownModel.reason`, `427-473` `formatUnknownModels`; commit
`14b32a0`).

**Register the cross-cutting agent explicitly.** The single combined cross-file pass
must be registered here with a restricted, explicit tool set (`read` + `grep`, no
`glob`/`list`). Omitting the registration makes OpenCode fall back to a default agent
with full tools that crawls the whole repo — the reason the cross-file pass used to
wander for its entire time budget. Directory crawling is exactly what made it wander
into unrelated packages, so `glob`/`list` are deliberately withheld ([observed]
`opencode.ts:125-134`).

**One accepted residual.** The `PATH`-prepend trick forces the pinned binary, but it
does not harden the SDK's own bare `launch("opencode")` spawn against a Windows
cwd-search hijack. Reimplementing the SDK's server bootstrap to inject an absolute path
was explicitly rejected as not worth the maintenance burden: the deployment target is
POSIX, where `execvp` never searches cwd. This is a knowingly accepted residual, not an
oversight, and must not be silently reintroduced as a "fix" ([observed]
`opencode.ts:305-314`).

### Muse Spark via Meta Model API

Muse Spark uses the existing OpenCode engine, but OpenCode `1.18.4` does not ship a
resolvable `meta` provider. `buildOpencodeConfig` therefore synthesizes one only for an
in-use `meta` API-key entry without an `upstream`; an entry with `upstream` remains an
alias and never redirects that upstream's credential to Meta. The native provider's
destination is fixed to `https://api.meta.ai/v1`, its credential is an environment
interpolation (never the key value), and its adapter is `@ai-sdk/openai` so requests use
the Responses API and preserve encrypted reasoning across tool turns. The generic
`@ai-sdk/openai-compatible` adapter is deliberately not used because its Chat
Completions path loses that continuity [observed:
`opencode.ts` `META_MODEL_API_BASE_URL` / `META_MUSE_MODELS` / `buildOpencodeConfig`].

Provider selection is forward-compatible at the provider boundary, not coupled to the
current Muse family name: every referenced non-empty `meta/<model>` id is declared on
the synthesized Meta provider. Known Muse Spark 1.2 and 1.3 standard/Contributor ids
receive their published limits, multimodal inputs, high reasoning, and encrypted
reasoning inclusion from `META_MUSE_MODELS`; a future id such as `meta/muse-foo` is
declared with neutral metadata rather than guessed capabilities. This deliberately
moves validation of an unknown-but-well-formed Meta id from OpenCode's local preflight
to its first Meta request, in exchange for new Meta names working without an ECR
release [observed: `opencode.ts` `META_MUSE_MODELS` / `buildOpencodeConfig`].

## Claude Code CLI Containment

The Claude Code engine runs each review pass as a single stateless
`claude -p --output-format stream-json --verbose` subprocess fed the task on stdin.
The JSONL stream makes tool activity observable while the pass runs instead of leaving
only a periodic heartbeat until the final result. The incremental decoder emits only
bounded lifecycle metadata, read-tool names with confined repo-relative targets, and
an `MCP <server>.<tool>` line for a granted `mcpServers` tool (see "Progress line"
under Configured MCP Servers); raw assistant text, tool results, grep patterns, and
attempted host paths never reach the progress or error logs because model output is
untrusted and may contain source secrets or terminal/log-injection payloads. If a stream ends without a final result,
or its error result has no explicit message, parsing returns a fixed diagnostic rather
than falling back to the raw JSONL transcript. The fixed diagnostic carries the child
exit code and may derive an actionable, fixed category from stderr only when no stream
was emitted (rejected flags, authentication, or launch failure); arbitrary stderr is
never copied into logs, and only an explicit final-result error message reaches
provider-error classification. Every task-specific progress line is tagged with the
stable agent bucket by the review pipeline, so concurrent passes remain attributable
[observed] `claude-code.ts` `claudeExitDiagnostic`/`runClaudePrompt`, `review.ts`
`formatAgentActivity`/`taskProgress`; tests in
`claude-code.test.ts` and `review-internals.test.ts`. The argv and child environment
are built to keep an untrusted PR (the review input) from turning that subprocess into
code execution or credential exfiltration.

Every production structured-output parser carries a draft-07 JSON Schema generated
from the same Zod contract used at the local trust boundary. The Claude runtime passes
that schema through `--json-schema`; Claude Code validates the final `StructuredOutput`
tool call and re-prompts inside the original session when a required field or type is
wrong. The validated `structured_output` object is then serialized through the local
Zod parser again — provider validation improves reliability but never replaces local
validation. If Claude exhausts its in-session structured-output retries (or claims
success without returning `structured_output`), the runtime makes one clean-process
attempt and accounts for both attempts; it never accepts unvalidated fallback text
[observed] `schema.ts` `structuredParser`; `opencode.ts` `promptAndParse`;
`claude-code.ts` `buildClaudeArgs`, `parseClaudeResult`, `runClaudePrompt`,
`claudeCodePromptAndParse`.

**Flags.** `--safe-mode` disables CLAUDE.md/hooks/MCP/plugins while keeping OAuth;
`--bare` is deliberately **not** used because bare mode ignores
`CLAUDE_CODE_OAUTH_TOKEN` and keychain OAuth and would break subscription auth. Also
`--strict-mcp-config` and `--permission-mode dontAsk` ([observed]
`claude-code.ts:241-321` `buildClaudeArgs`).

**Tool scoping is counter-intuitive and load-bearing.** In this CLI an absent or empty
`--allowedTools` list default-**allows** reads; it does not default-deny. So two things
happen together: every **granted** read tool (`Read`/`Grep`/`Glob`) is path-scoped to
the review tree with a `//<cwd>/**` allow rule, and every read tool **not** granted is
denied explicitly **by name** via `--disallowedTools`. The one scope beyond the tree is
the run's patch directory (`extraReadRoots`): in CI it sits under the base checkout,
outside the PR-head tree, and holds only patch text ecr wrote itself. The rest of
`.runs/` stays unreadable (see LLP 0004 "Patch Workspace"). Assuming standard allow-list
semantics (unlisted = denied) would silently reopen every unscoped read tool — a bare
`Grep` no less than a bare `Read` would let an injected instruction read
`~/.claude/.credentials.json`, `.env*`, or SSH keys and emit them into a finding. This
was verified empirically against the installed CLI: in-tree reads succeed, out-of-tree
reads are denied by the unmatched-rule denial, and a withheld tool is denied by name
([observed] `claude-code.ts:241-321`; behavior verified against `claude 2.1.212`).
Write/exec/network tools (`Bash`, `Edit`, `Write`, `NotebookEdit`, `WebFetch`,
`WebSearch`, `Task`, …) are always denied for every pass regardless of role, via the
`ALWAYS_DENIED_TOOLS` enumeration. Permission rules alone cannot fail closed for tools
outside the read set, and a `*` deny breaks tool calling outright — both verified
against `claude 2.1.212`.

**`--tools` is the outer bound.** `--tools` is not a permission rule: it names the
built-in tools the CLI **loads**. ecr passes exactly the granted read tools
(`Read,Grep,Glob` or fewer), and `""` for the coordinator and the no-tools fallback.
A tool that is not loaded cannot be called, so a new tool in a future CLI version
stays out without anyone adding its name. The deny list was not enough on its own:
against `claude 2.1.280`, `dontAsk` rejected `Monitor` and `Workflow`, but
`EnterWorktree` created a git worktree, `RemoteTrigger` listed the logged-in
account's cloud routines, and `SendMessage` and `Skill` ran, because those tools ask
no permission. MCP tools (the research tools) and the CLI's `StructuredOutput` tool
(used by `--json-schema`) are outside the built-in set and stay loaded — also verified
against `2.1.280`. The scoped allow rules and `ALWAYS_DENIED_TOOLS` stay as inner
layers ([observed] `claude-code.ts` `buildClaudeArgs`, `ALWAYS_DENIED_TOOLS`).

**The env is an allowlist.** The child env is built from `CHILD_ENV_ALLOWLIST` (PATH,
HOME, locale, tmp, proxies, config dirs — what a CLI needs and nothing else), never a
copy of `process.env`. The review runs over untrusted PR content, so ambient secrets
(`GH_TOKEN`, CI tokens) must not exist in the child's environment at all. This also
strips ambient `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN`: Anthropic's documented env
precedence lets an ambient API key override subscription OAuth, so leaving them out
forces the subscription to be used ([observed] `claude-code.ts:113-152, 785-790`).

**The symlink gap is closed upstream, not here.** The path-scoping allow rules do not,
by themselves, close the exfil path for a symlink committed inside the PR-head tree that
resolves outside it (e.g. `docs/notes.md -> ~/.claude/.credentials.json`): the CLI
permission check matches the literal in-tree path argument, but `Read`/`Grep` then
follow the symlink via `fs`. That gap is closed **upstream**, at read-root
materialization, which strips escaping symlinks (`removeEscapingSymlinks` in
`scrub.ts`, run by `prepareReadRootAsync`). Runs whose read root is the user's own
checkout (local diffs) skip the sweep — the user is the trust principal for their own
tree ([observed] `claude-code.ts:265-273`; see [LLP 0001](0001-trust-model.principles.md)
and the read-root materialization in `github-pr.ts`).

## Configured MCP Servers

A root config can grant remote MCP servers to named passes with `mcpServers`, for
example a code sandbox in which a reviewer or the verifier checks how a tool behaves.

**The server's scoped token is the boundary.** A pass that reads untrusted PR content
can be steered into calling the tools it was granted, with input the PR author wrote.
No rule in ECR can stop that. So the token must be one minted for this review run: a
child token with a short lifetime, a small budget and only the tools the config names,
revoked when the run ends. The workflow mints and revokes it, and the parent token
never reaches the review step. A tricked pass then gets one throwaway sandbox for a
short time and nothing else. A code sandbox must also hold no credentials.

**Decision: a review sandbox has no network access.** Before this feature a prompt
injection could only change the comment. With open egress, code a tricked pass runs in
the sandbox could send out what the pass read, or fetch more instructions. With egress
off it can only return output to the pass, so that property holds again. A review does
not need the network there: documentation comes from the research MCP on the runner.
The cost is that a pass cannot install a package or clone a repository in the sandbox.
The server enforces this on the token; `requireNoNetwork` makes ECR refuse a token
whose info does not say `"network": false`. Everything below is a second layer.

The same server can also take `sudo` from the sandbox user (expo/expo-sandbox-mcp#10).
Its sandboxes give that user passwordless `sudo`, so code a tricked pass runs could
become root in the sandbox. `requireNoSudo` makes ECR refuse a token whose info does
not say `"sudo": false`. A server that does not know the limit leaves the field out,
and ECR refuses that token too.

**The engines start a local proxy, never the remote server.** Like the documentation
MCP ([LLP 0013](0013-platform-research.explainer.md)), the proxy is a process that ECR
ships and the config cannot replace. Each engine gets a stdio entry that starts it with
one owner-only settings file. The engine config holds no url and no token. The proxy
reads the token from the env var the settings name. The entry starts a small wrapper,
not the proxy itself: both engines merge their own environment into an MCP child, so
the wrapper starts the proxy with a built environment (locale, network proxy settings
and that one server's token). The model key, `GH_TOKEN` and other servers' tokens stop
at the wrapper ([observed] `mcp-proxy/wrapper.ts`, `mcp-proxy/child-env.ts`). The proxy
does six things the engines cannot do ([observed] `mcp-proxy/server.ts`,
`mcp-proxy/audit.ts`, `mcp-servers.ts` `createMcpProxyRuntime`):

- **Scope check.** ECR cannot read the scope of an opaque bearer token, but a server
  that scopes tokens lists only the tools a token may call. The proxy lists the
  server's tools first and refuses the server when it offers a tool outside `tools`
  and `extraTokenTools`. A full token fails this check. The check proves the tool
  scope only, not the lifetime or the budget. The proxy follows `nextCursor` through
  every page of the list, up to 20 pages. A list it cannot read to the end, because a
  cursor repeats or the cap is passed, makes the server unavailable for the run: an
  unread page could hold an extra tool.
- **Token check.** When the config sets `tokenInfoUrl`, the proxy first asks that
  endpoint what the token is, and uses the server only when the answer is
  `scoped: true` with an `expiresAt` still ahead, and with `requireNoNetwork`,
  `network: false`, and with `requireNoSudo`, `sudo: false`. The url must have the
  same origin as the server, and a redirect is refused, so the token goes nowhere else.
- **Call budget.** `maxCalls` bounds the calls of one run, summed over every pass. The
  count lives in the run's audit file because each Claude pass starts its own proxy.
  A routed `ecr ci` run reviews each scope with its own `runReview`, so `ci.ts` makes
  one audit for the whole invocation and every scope spends from it. Each scope tags
  its events, so its run log reports its own calls. The audit lock is a directory. A
  lock older than two seconds belongs to a proxy that died while it held it, and the
  next waiter renames it away, so a killed proxy cannot block the server for the run.
- **Deadline.** `timeoutMs` ends one call. When the engine cancels a call, the proxy
  aborts the remote call too. OpenCode applies its `mcp` entry `timeout` to discovery
  and to every tool call, so ECR sets it to `timeoutMs` plus a margin, and never below
  what discovery needs. The proxy's own deadline then fires first.
- **Bounded, labeled output.** A result keeps its text parts only, is cut at
  `maxOutputBytes` on a character boundary, and starts with a notice that it is untrusted data. Sandbox output
  is PR-influenced, like the diff.
- **Audit.** Each call records the tool, the size and hash of its arguments, its
  duration and its output size. Arguments and output are model and PR content, so
  their text is never written. The run log gets one summary per server.

**Grants.** The grant is per pass and per tool. A reviewer id, `verifier` or
`cross-cutting` gets a server only when its `agents` list names it, and only the
`tools` listed are callable. `coordinator`, `stack-verifier` and `adjudicator` never
get a server, and the schema refuses an `agents` list that names one. The feedback
adjudicator reads the PR author's replies, so it runs under its own `adjudicator` id
with the verifier's read-only tools and model, and never inherits the verifier's grant
([observed] `adjudicate.ts`, `opencode.ts` `ADJUDICATOR_AGENT`). On the Claude engine each granted tool is an
`mcp__<server>__<tool>` entry in `--allowedTools`, and under `dontAsk` every other tool
of that server is refused. On OpenCode a `<server>_*: false` switch turns the server
off for every agent, and the granted names are switched back on per agent ([observed]
`mcp-servers.ts`, `claude-code.ts` `buildClaudeArgs`, `opencode.ts`
`buildOpencodeConfig`). OpenCode names a tool `<server>_<tool>`, so the schema refuses
a server and tool whose name is a research tool name, such as server `platform` with
tool `docs_search_platform_docs`.

**Token env.** The shared Claude child env stays an allowlist. Only the `claude`
process of a pass granted a server gets that server's token env, so the proxy it
starts can read it. Other passes never hold the token. A token env must not name a
`FORBIDDEN_TOKEN_ENVS` secret, a model credential (including the Codex subscription
tokens `ecr setup-auth` exports, and `XAI_OAUTH_REFRESH_TOKEN`) or an `auth.tokenEnv`, because the server would
receive it. That rule runs at load and again before each engine
starts, against the run's own auth (a routing manifest can replace the root's), like
`auth.tokenEnv`. `mcpServers` is root-only: a scope config cannot add a server, because
a server receives a credential. A server whose token env is unset is skipped, so a
local run without the token still works ([observed] `mcp-servers.ts`
`assertMcpServerTokenEnvs`/`availableMcpServers`, `schema.ts`
`McpServerConfigSchema`/`ScopeReviewConfigSchema`).

**Progress line.** Both engines log a granted tool call as `MCP <server>.<tool>`, with
the pass's agent and label in front. The line is written when the model asks for the
tool, so it shows a request, not a finished command. It does not say whether the call
ran, failed or was refused. The proxy audit records that, and the run log gets its
per-server summary. The line never holds the tool's input. On OpenCode that means
the part's `title` is dropped for these tools, since it can echo the input. A call to a
tool the pass was not granted gets no line, and research tool calls are not logged
this way ([observed] `claude-code.ts` `claudeActivities`, `opencode.ts` `pollForCompletion`,
`mcp-servers.ts` `opencodeMcpActivity`).

**Fork pull requests.** In `ecr ci` a fork pull request gets a server only when the
server sets `forkLabel` and the pull request has that label. Without `forkLabel` a
fork never gets the server. A failed lookup counts as a fork. The label is not tied to
a commit and stays on through later pushes, so it must be a label of its own, and a
maintainer removes it when new commits arrive. Local runs skip this gate: the person
at the terminal is the trust principal ([observed] `ci.ts`
`gateMcpServers`, `mcp-servers.ts` `mcpServersForPullRequest`).

**The prompt is guidance, not a control.** The verifier prompt names the granted
servers and tells it to check tool behavior on inputs it writes itself, not on the
pull request's own code, and to treat tool output as data. An injected pass can ignore
all of that. The prompt improves review quality. It is not part of the boundary
([observed] `prompts.ts` `buildVerifierSystem`).

## Credential Resolution and Forwarding

`auth.ts` decides whether every in-use provider has a usable credential and stages the
credential for the run, guarding at each step against forwarding the wrong or a
forbidden secret. The threat is concrete: `auth.tokenEnv` names the env var whose value
becomes the provider credential, and that config is loaded from the repo — in the CI
auto-review path it can be PR-controlled.

**Two deny checks.** `FORBIDDEN_TOKEN_ENVS` refuses well-known unrelated secrets
(`GITHUB_TOKEN`, `AWS_*`, `NPM_TOKEN`, `SSH_PRIVATE_KEY`, …) so a PR cannot point
`tokenEnv` at one and have it shipped to the external model provider ([observed]
`auth.ts:36-58`; `AGENTS.md:75-77`). Separately, `ANTHROPIC_TOKEN_ENVS`
(`CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_AUTH_TOKEN`) is kept **out** of the forbidden set
— an anthropic entry may legitimately name them — but is enforced by a cross-provider
ownership guard: a non-anthropic entry naming an Anthropic token env is refused.
Without that guard, `{provider:"openai", tokenEnv:"CLAUDE_CODE_OAUTH_TOKEN"}` passes
both other checks and forwards the Anthropic subscription token to a foreign provider
([observed] `auth.ts` `ANTHROPIC_TOKEN_ENVS`; commit `93aaf30`). The same guard
covers `XAI_TOKEN_ENVS`: a non-xai entry that names `XAI_OAUTH_ACCESS_TOKEN` is
refused, and `XAI_API_KEY` is owned through `PROVIDER_KEY_ENV`.
`XAI_OAUTH_REFRESH_TOKEN` is refused for every provider, including `xai`
(`authShapeRefusal`). A review uses the access token only.
The name is in `MODEL_CREDENTIAL_ENVS`, so an MCP server cannot use it as its
token env. It is not in `XAI_TOKEN_ENVS`, which would let an xai entry pass
the ownership check.
`CODEX_OAUTH_TOKEN_ENVS` gives both Codex names to `openai`. `upstream` counts as
the owner only for an api-key alias. An oauth entry is staged under its own
`provider`, so `upstream` decides nothing there. An xAI credential never passes
through an alias: an `xai` alias is synthesized with the openai-compatible SDK and
no host ([observed] `auth.ts` `checkAuthEntry`; `opencode.ts` `buildOpencodeConfig`).

**Scoped to providers in use.** Auth checks (`checkProviderAuth`) and credential
forwarding are scoped to only the providers a resolved model actually routes to. A dead
`auth` entry for an unused provider must neither block a run nor have its `tokenEnv`
forwarded — otherwise the shipped default `openai` api-key entry would spuriously block
an all-anthropic config, and forwarding a dead entry would reintroduce the exact
secret-forwarding the guard prevents ([observed] `auth.ts:378-392`).

**Isolated staging, engines kept separate.** `prepareAuth` writes all OAuth credentials
into one **isolated** OpenCode `auth.json` under a temp dir pointed to by
`XDG_DATA_HOME`, so a run's injected credentials never touch the developer's real
`auth.json` ([observed] `auth.ts` `prepareAuth`). It must run and complete before the server
starts, because it mutates env the spawned server reads — documented as a precondition,
not a convenience ([observed] `auth.ts` `prepareAuth`). Anthropic credentials **never** pass
through this path at all: anthropic is Claude-engine-only, so its credential is injected
per-invocation into the Claude CLI child env by `startClaudeCode`, keeping the two
engines' credential plumbing fully separate ([observed] `auth.ts` `prepareAuth`;
`claude-code.ts` `claudeTokenCredential`).

**xAI follows the Codex file, not the Claude child env.** A `xai` oauth review writes
the SuperGrok access token into that same isolated `auth.json`: `type` `oauth`, `access`
set, `refresh` empty, `expires` from the JWT `exp` claim. `prepareAuth` does not copy
that token into `XAI_API_KEY`. An api-key entry that names `XAI_OAUTH_ACCESS_TOKEN` is
refused: `api-key` is the schema default, and it would send the token as a key with no
expiry check. An opaque xAI value is refused before any pass, and the
message names `ecr setup-auth`. A JWT that is expired, or that has 120 seconds or less
left, fails the same way, because the isolated entry has no refresh token. 120 seconds
is the point where OpenCode would refresh on the first request. Under about
two hours left, `doctor` and the run both warn and continue: `prepareAuth` returns the
warnings of the tokens it staged, and `runReview` prints them. The hard failure stays
at 120 seconds on purpose. A token that lapses later still fails the passes that run
then, and the warning says so. The token is short-lived: an access token from the
pinned OpenCode's SuperGrok login had `exp − iat` = 21600 seconds, and OpenCode stored
the same deadline in `expires` ([observed] 2026-11-27). The pinned OpenCode sends the
staged token as a bearer to `https://api.x.ai/v1/responses`, because no `provider.xai`
block changes the SDK's default host ([observed] 2026-11-27 with a placeholder token,
which that host refused with 400). With a real token staged the same way, one direct
request and one local review on `xai/grok-4.7` completed ([observed] 2026-11-27; the
token's scope held `grok-cli:access` and `api:access`). The user's
`~/.local/share/opencode/auth.json` is written by OpenCode during
`opencode auth login` and is only read by setup-auth, which exports the access token.
API-key mode copies the configured env into `XAI_API_KEY` (`PROVIDER_KEY_ENV`) and
writes no oauth entry. An `xai` api-key entry with no `tokenEnv` and no `XAI_API_KEY`
still passes and relies on OpenCode's own login, as it did before `XAI_API_KEY` had an
owner. `XAI_OAUTH_ACCESS_TOKEN` belongs to `xai` the same way
`CLAUDE_CODE_OAUTH_TOKEN` belongs to `anthropic` ([observed] `auth.ts`
`checkOauthTokenShape`, `XAI_TOKEN_ENVS`, `oauthAuthJsonEntry`, `prepareAuth`).

**A deliberate re-check at the forwarding site.** The deny-list check (`checkAuthEntry`)
is re-run at the Claude CLI credential-forwarding site inside `startClaudeCode`, in
addition to `prepareAuth`, because `REVIEWER_MODEL` bypasses `prepareAuth`/
`checkProviderAuth` entirely. `startClaudeCode`'s forward path is the one code path that
still forwards a config-named secret in that case, so without the re-check a config
could point `tokenEnv` at `GITHUB_TOKEN` or a foreign provider's key and ship it to
Anthropic as the bearer ([observed] `claude-code.ts:791-802`). `REVIEWER_MODEL` itself
is treated as a deliberate local-dev override that defers to OpenCode's ambient login,
not a hole, because it requires an explicit env var the CI workflow never sets
([observed] `auth.ts:498-504`).

**OAuth token shape drives staging.** `oauthAuthJsonEntry` stages an OpenAI OAuth
credential by what the token **is**: a JWT access token (three base64url segments) is
used as-is with its own `exp` claim and never refreshed; an opaque OpenAI value is
stored with `expires: 0` so OpenCode's codex plugin mints access tokens via its refresh
flow. That opaque-as-refresh branch is **openai-only**. A JWT for any other provider,
including xAI, is staged as the access token with an empty `refresh`. Mixing the two
breaks because refresh tokens are **single-use** — the
refresh-token-as-static-secret strategy died in production (every pass "Token refresh
failed: 401"; the shared copy was spent by its first use). The opaque strategy is only
safe when the run is the token's **sole** consumer; a value shared across runs or repos
dies on first rotation ([observed] `auth.ts` `oauthAuthJsonEntry`; commit `188f852`, euxy#8). The
hard-fail bar for `checkOauthTokenShape` is deliberately narrow for providers whose
format we do not know — "this cannot be a
valid credential" (whitespace, absurd length, an API key in OAuth mode, a
provably-mangled `sk-` prefix), not "this looks odd" — because a false rejection blocks a
working setup, which is judged worse than the failure being prevented ([observed]
`auth.ts` `checkOauthTokenShape`). xAI is judged more strictly: the value must be a
JWT access token, because the isolated entry cannot refresh.

## Subprocess Spawning Rules

`exec.ts` is the only sanctioned way to spawn a child process in the codebase — a hard
convention ([observed] `AGENTS.md:44-45`). It wraps `execFile`/`spawn` with array args and
no shell, and every module that spawns `git`/`gh`/`claude`/`opencode`/`taskkill` builds
on its trusted-path helpers.

**Trusted absolute paths, resolved from a trusted cwd.** No binary is ever spawned by a
bare command name while the process cwd may be the untrusted PR-head tree. Every spawn
resolves to an absolute path via `resolveOnPath`, and the lookup runs from `tmpdir()`,
never the process's own (possibly PR-tree) cwd. Windows `where` (and libuv for a bare
name) searches the current directory before PATH, so a PR-committed `claude.exe` at the
repo root would otherwise win the lookup and run with the engine's credentials in its
env; resolving from a host-controlled tmpdir means the in-tree shim is never even found
([observed] `exec.ts:348-364` `resolveOnPath`). `pathInside` is the backstop: any
resolution that lands inside the reviewed tree is refused ([observed]
`exec.ts:266-305` `resolveTrustedTool`, `366-373` `pathInside`;
`claude-code.ts:682-699` `resolveClaudeCli`; `opencode.ts:269-296` `resolveOpencodeCli`). The
one deliberate exception: a binary that comes from `ecr`'s **own** bundled
`node_modules` (via `require.resolve`, relative to the module, not cwd) skips the
in-tree refusal — it is trusted by construction, and `ecr`'s own `node_modules` commonly
sits under cwd when `ecr` reviews itself, which a blanket in-tree refusal would wrongly
reject and break the self-review CI run ([observed] `opencode.ts:282-289`).

**Process-group kill on abort.** `run` enforces its own timeout and kill, not `spawn`'s
native `timeout` option, because native timeout sends `killSignal` once, to the direct
child only, with no `SIGKILL` escalation — insufficient against a child that traps
`SIGTERM` or a shim wrapper (volta/mise/asdf) whose real work runs in a grandchild
([observed] `exec.ts:121-133` `runWithInput`). Detached children form their own process
group and are killed as a whole group (`process.kill(-pid, sig)` on POSIX,
`taskkill /T /F` on Windows), with a grace timer escalating to `SIGKILL`, so a review
aborted by Ctrl-C never orphans a credential-bearing `claude`/`opencode` child running
unbounded ([observed] `exec.ts:143-148, 162-189`). A timeout never throws synchronously: a killed
child resolves with `timedOut: true` in the result regardless of the `check` flag, so
callers get one consistent shape to distinguish "our own deadline fired" from a real
command failure ([observed] `exec.ts:71-87, 181-189, 230-250`).

**Structured stdout observation stays inside the capture bound.** Spawn/input callers
may observe stdout chunks as they arrive, but only the bytes admitted by `maxBuffer`;
the observer is best-effort and its exceptions cannot affect the child. Claude uses
this seam to decode `stream-json` without piping raw subprocess output to the terminal,
while the complete bounded stdout remains available for final-result parsing
([observed] `exec.ts` `RunOptions.onStdout` / `runWithInput`; `claude-code.ts`
`createClaudeActivityStream`).

**Interactive children stop in two steps.** `spawnPiped` and `spawnInherited` start
the children of `ecr attach`. On `SIGINT` or `SIGTERM` the handler sends them `SIGTERM`,
waits up to 3 seconds, then sends `SIGKILL`, and only then runs the `runAtExit` cleanups.
A `spawnPiped` child leads its own process group and is signalled as a group. A
`spawnInherited` child stays in the foreground group, because only that group may use
the terminal. `SIGHUP` gets a handler only once a `spawnPiped` child exists, or a caller
passes `hangup` to `runAtExit`: such a child does not get the hangup of a closed terminal,
and a handler for every command would undo `nohup`. `ecr attach` passes `hangup`, because
its temp directory holds a transcript and maybe a PR checkout, and it always runs in a
terminal ([observed] `exec.ts` `onSignal`, `stopChild`, `installHangupCleanup`, `runAtExit`).

**Stdout to a file.** `run` can send a child's stdout to a file (`stdoutPath`) and not
to a pipe. It is for a tool that exits before a pipe is drained: under Node, the pinned
`opencode export` lost the end of an export larger than the pipe buffer. The option
routes through the same spawn path, so the process-group timeout still applies
([observed] `exec.ts` `RunOptions.stdoutPath` / `runWithInput`; `session-archive.ts`
`exportOpencodeSession`).

## Retry Taxonomy

The runtime tells apart five failure classes and handles each differently. Conflating
any two reintroduces a specific bug.

**Wall-clock timeout — abandon, never retry.** A timeout on a pass means the
investigation is non-convergent; a plain retry just repeats it. So an `AgentTimeoutError`
must be treated as "abandon this task", and it propagates untouched through
`withTransientRetry`/`isTransientApiError`/`isRateLimitError` even though its message may
contain digits — it is never classified as transient or rate-limited ([observed]
`opencode.ts:677-711`, `925-960`; commit `3aeb82b`). The pass deadline is computed once
per `promptAgent` call and shared across the initial attempt and any stall retry, so no
retry can push a pass past its declared cap — `review.ts`'s overall budget math depends
on that ([observed] `opencode.ts:758-761`).

**Stall — one clean-slate retry, after an evidence check.** A silent (zero-token)
request is distinct from a slow-but-thinking one and from a genuine timeout. It gets
exactly one clean-slate retry (fresh session) if budget remains, but is first checked
against rate-limit evidence: stall plus recent explicit evidence means **wait**, not
retry, because re-sending the whole context into a limited account only makes it worse
([observed] `opencode.ts:526-587`; incident eas-cli#4084). OpenCode retries a provider error
(429, overloaded, 5xx) itself and reports it only as a session status of type `retry`.
The poll loop reads that status and keeps the pass's last provider message. A stall's
coverage note quotes it, or says the cause is not known (`stallCause`; incident
expo/expo#55804). The stall watchdog window is
always capped at half the pass's own `maxWaitMs` so it can never outlast the deadline it
protects ([observed] `opencode.ts:552-555`).

**JSON-parse failure — same-session corrective first.** Claude Code receives the local
parser's draft-07 JSON Schema and performs validation-aware retries inside the original
session before returning `structured_output`; this retains the investigation context
and names the exact missing field/type to the model. Local Zod validation still runs on
the provider-validated object. If those in-session repairs are exhausted, Claude gets
one fresh-process corrective attempt; both attempts remain in cost/token accounting.
OpenCode has no equivalent structured-output seam, so a reply that will not parse is
retried in the **same** OpenCode session first: the model still holds all the file
context it read, making the corrective a cheap cache-read
re-emit with better recall than re-investigating; only if that also fails does it fall
back to a fresh session. Claude's legacy/no-schema path retains one fresh-process
corrective as defense in depth. Parse failure and timeout are handled by entirely
separate mechanisms and must not be conflated ([observed] `schema.ts`
`structuredParser`; `claude-code.ts` `claudeCodePromptAndParse`; `opencode.ts`
`promptAndParse`).

**Finalize and corrective prompts run with every tool disabled.** The "stop and return
what you have" finalize and the "re-emit valid JSON" corrective are sent with `NO_TOOLS`
(every tool disabled, per-request), not merely instructed in prompt text. A prompt-level
plea is not enough: the finalize reply once opened seven more files and then blew its
window, losing the whole pass ([observed] `opencode.ts:120-124`).

**Transient vs rate-limit backoff.** A generic transient error (429/5xx/network blip)
retries on a fast `2s/8s` schedule (`TRANSIENT_BACKOFF_MS`); a rate-limit-classified
error gets a slower `15s/45s/90s` schedule (`RATE_LIMIT_BACKOFF_MS`), because a limited
account stays limited for tens of seconds to minutes and the fast schedule just burns
retries without waiting long enough ([observed] `opencode.ts:913-921`; commit
`188f852`).

**Subscription usage-limit — engineered to fail fast.** A subscription usage cap
(distinct from a transient throttle) resets hours later, not in seconds. Its error text
is deliberately phrased to **miss** the transient regex (`isTransientApiError`): no "rate
limit"/"429"/"too many requests"/"overloaded" substrings, and the interpolated reset
epoch is one long digit run with no internal word boundary so it cannot match `\b429\b`.
Without this it matched the 429 pattern and burned the whole rate-limit schedule on
three doomed retries. Any future edit to that message string, or to the transient
pattern list, risks re-matching it and reintroducing the bug ([observed]
`claude-code.ts:438-455` `usageLimitMessage`).

**Rate-limit evidence.** `throttle.ts` turns explicit OpenCode-log 429 lines into hard
evidence: `RateLimitWatch` scans only `level=ERROR` lines for a 429/rate-limit
signature (a chatty INFO line mentioning "retry" must not count), and fails soft — a
missing or unreadable log yields "no evidence", never an error ([observed]
`throttle.ts:33-45, 78-105`). During OAuth runs `prepareAuth` has pointed
`XDG_DATA_HOME` at the run's isolated dir, so the watched log belongs to exactly this
run's server with no cross-talk. The Claude Code engine has no such log, so it points
its `RateLimitWatch` at a deliberately nonexistent path — otherwise stale 429s from
unrelated OpenCode use on the same machine would be counted as evidence for a
Claude-engine run — and feeds evidence directly via `note()` per invocation instead
([observed] `claude-code.ts:860-864`; `throttle.ts:64-75`).
