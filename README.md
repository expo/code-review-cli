# @expo/code-review-cli

A config-driven, multi-agent AI code reviewer. Specialist agents review a diff in
parallel; a coordinator consolidates their findings into one structured review.
The same engine runs locally (advisory) and in CI (posts one PR comment). The CLI
is the **engine** — each repo supplies its own agents and settings under
`.expo-agents/code-review/`, so behavior is configured per-repo, not baked in.
(Repos set up before 0.15 keep their `.expo-code-review/` directory: every command
looks for the new name first and falls back to the old one, and `ecr init` reuses
an existing legacy directory rather than starting a second one.)

> **Status: experimental.** Comment-only and non-blocking — it never blocks a merge
> and never auto-approves. See [`ROADMAP.md`](./ROADMAP.md).

Inspired in part by Cloudflare's [_How we built our AI code review bot_](https://blog.cloudflare.com/ai-code-review/).

This README is the scannable overview. Every subsystem has a detailed design doc
under [`llp/`](./llp/) — start with
[LLP 0000](./llp/0000-expo-code-review-cli.explainer.md), the system map.

```mermaid
flowchart TD
  SRC["Source<br/>local git · GitHub PR (gh)"] --> FILTER["Noise filter<br/>drop lockfiles · generated · binary"]
  FILTER --> CHUNK["Chunk<br/>by changed lines (large diffs only)"]
  CHUNK --> AGENTS["Agents (parallel)<br/>each .md in agents/ · read·grep·glob·list"]
  CHUNK --> XCUT["Cross-cutting pass<br/>multi-file issues (large diffs)"]
  AGENTS --> COORD["Coordinator<br/>dedupe · re-judge · decide"]
  XCUT --> COORD
  COORD --> VERIFY["Verify<br/>quote-ground · adversarially verify criticals"]
  VERIFY --> REPORT["Reporter<br/>one PR comment (CI) · terminal (local)"]
```

## Why not just `claude -p "review this diff"`?

A one-shot prompt in a workflow works — until the failure modes show up. The
engine exists for those:

- **Everything the reviewer reads is attacker-controlled.** The diff, the PR
  description, and the repo files are all input an outside contributor wrote —
  and a bare CLI run obeys instruction files from that same checkout
  (`CLAUDE.md`, `.mcp.json`, plugins) while holding the model credential and
  comment token. Here, configuration comes only from the trusted base commit,
  those files are scrubbed before the engine starts, and every pass is read-only
  ([details below](#the-security-gap-specifically)).
- **Confident-but-wrong findings post as-is.** Raw model output is the review.
  Here, every finding is quote-grounded against the real file and criticals are
  adversarially verified before anything is posted.
- **Failures read as silence or approval.** A one-shot call that stalls, gets
  rate-limited, or returns garbage either fails the job or posts nothing. Here,
  each failure class has its own bounded retry, a failed run never renders as a
  clean result, and CI always posts a terminal comment.
- **Big diffs blow the context window.** Large PRs are chunked with a separate
  cross-cutting pass for multi-file issues; specialist agents run in parallel; the
  prompt layout is cache-stable, and every run reports tokens, cost, and cache
  hit rate.
- **Noise wastes the model's attention.** Lockfiles, generated bundles, and
  binaries are filtered before the model sees them — recorded, never silently
  dropped.
- **Comment spam.** One fingerprinted comment updated in place, with `/dismiss`,
  severity floors, inline ignores, and author-reply tracking — not a new wall of
  text per push.
- **Review prompts rot.** `ecr ref-check` fails when a prompt cites code that
  moved or vanished, and every run warns loudly if a provider substituted a
  different model than configured.

### The security gap, specifically

A review bot is a process holding a model credential and a GitHub write token
that reads attacker-controlled input for a living. A bare `claude -p` workflow
typically checks out the PR head and hands the model broad tools — so a PR that
says the right words can run code, read secrets, or post as you. The trust model
here ([LLP 0001](./llp/0001-trust-model.principles.md)) is built around that:

- **No PR-controlled code is ever built or executed.** The engine runs as the
  published npm package via `npx`; the scaffolded workflows check out only the
  base commit, with `persist-credentials: false`.
- **The model has no write tools and no ambient web.** `Read`/`Grep`/`Glob` only
  — never `Bash`, `Edit`, or `WebFetch`. An injected instruction has nothing to
  act with; the worst it can do is produce a wrong finding, which then has to
  survive verification.
- **Review policy is not PR-editable.** Config, prompts, rosters, and the auth
  mapping load from the PR's immutable base commit; `tokenEnv` is honored in
  exactly one root-owned place, enforced at the schema level and again by an
  independent CI guard step.
- **Credentials are compartmentalized.** Child environments are allowlists that
  omit ambient keys; the research MCP never sees a model credential, the model
  process never sees the search key, and outbound research queries fail closed
  on credential-shaped input.
- **Untrusted text can't impersonate the reviewer.** PR prose travels inside
  sanitized boundary markers, and every `<!--` in it is escaped so a forged
  state marker can't hijack the dismissal list. `critical`/`secrets` findings
  can't be dismissed or cleared by replies — enforced in code, not the prompt.
- **The blast radius is capped by design.** The review is advisory and
  comment-only: even a fully fooled model can't approve, merge, or block
  anything.

## Usage

Run via `npx @expo/code-review-cli <command>` (or the `ecr` / `expo-code-review`
binary once installed). On a repo that already has `.expo-agents/code-review/` set up,
getting model credentials for local runs is one command:

```bash
npx @expo/code-review-cli setup-auth
```

Reviewing a PR (`--pr`/`ci`) needs the GitHub CLI — `brew install gh && gh auth login`.
Everything else the reviewer needs (including the `opencode` runtime) ships with the
package.

### First-time setup

```bash
# 1. Scaffold .expo-agents/code-review/ + a CI workflow (--no-workflow to skip)
npx @expo/code-review-cli init
# 2. Get model credentials — guided; prints the export lines for your shell config
npx @expo/code-review-cli setup-auth
# 3. Verify env, config, and credentials
npx @expo/code-review-cli doctor
```

`setup-auth` reads the repo's config and walks through each credential it needs.
The scaffolded default is **Anthropic via the Claude Code CLI**: locally your
`claude` login is enough, and for CI it helps you mint a token with
`claude setup-token`. It also handles the alternatives (an OpenAI **API key**,
a **ChatGPT/Codex subscription** sign-in, a **SuperGrok subscription** sign-in,
or a Meta Model API key for **Muse Spark**). `doctor` offers to run it whenever a
credential is missing.

In CI, store the credential as the repo secret the scaffolded workflow forwards
(`CLAUDE_CODE_REVIEW_SHARED_API_TOKEN` by default — an `sk-ant-oat…` token from
`claude setup-token`, or an `sk-ant-api…` Console key; the CLI reads either).

Prefer **Muse Spark**, **OpenAI** (API key, or a ChatGPT/Codex subscription, or
both mixed), **Grok** (SuperGrok or an xAI API key), or another provider? See
[Other providers & auth modes](#other-providers) below.

### Reviewing (already configured)

```bash
# Review working-tree changes; prints here, posts nothing
ecr review
# Review a GitHub PR by number (preview only)
ecr review --pr 123
# …and post it as the PR comment
ecr review --pr 123 --post
# Preview once, save the exact result, and post it later without another model run
ecr review --repo owner/repo --pr 123 --save-review --json
ecr post-review --artifact .expo-agents/code-review/.runs/deferred/<artifact>.json --repo owner/repo --pr 123
```

Options (most to least common):

| Flag | What it does |
| --- | --- |
| `--pr <n>` | Review GitHub PR #n by number (diff fetched via `gh`, no checkout); not combinable with `--base`/`--head`/`--staged`. |
| `--post` | With `--pr`, also post the result as the PR comment (needs `gh` auth). Omit to preview only; re-run with `--post` to publish. |
| `--save-review` | With explicit `--repo` + `--pr`, save the exact preview as a private postable artifact. Mutually exclusive with `--post`. |
| `--staged` | Review only staged changes (index vs HEAD; not combinable with `--base`/`--head`). |
| `--base <ref>` | Base ref to diff against (default: merge-base with the default branch). |
| `--head <ref>` | Head ref to diff (default: working tree, incl. uncommitted changes). |
| `--agents <a,b>` | Run only these agents (comma-separated ids), even when their `paths` match no changed file; default: all. |
| `--route` | Let an LLM router pick the relevant agents from the diff. |
| `--repo <owner/repo>` | Repo for `--pr` (default: inferred from the current checkout). |
| `--json` | Emit machine-readable JSON on stdout. |
| `--no-fail` | Always exit 0 (otherwise a `request_changes` decision exits non-zero). |
| `-h`, `--help` | Show help. |

`--pr` uses the PR's diff (authoritative) and checks the PR head out into a
throwaway worktree so the agents' surrounding-source reads and the verifier see the
PR's versions of files — no manual `gh pr checkout` needed, and your working tree is
left untouched. (If that materialization can't run — e.g. not a git checkout — it
falls back to reading the current working directory.)

In CI it runs automatically from the scaffolded workflows — by label or a `/review`
comment (see **CI usage**). From Claude Code (or another agent), add a slash command
that runs it; eas-cli's
[`/expo-review`](https://github.com/expo/eas-cli/blob/main/.claude/commands/expo-review.md)
is a ready example to adapt.

### Command reference

| Command | What it does |
| --- | --- |
| `ecr init [--no-workflow] [--force]` | Scaffold `.expo-agents/code-review/` (config, agents, prompts) + a CI workflow. |
| `ecr init --monorepo` | …and add a `routing.jsonc` routing manifest (one default scope). |
| `ecr init --scope <dir>` | Scaffold a per-team scope under `<dir>` and register it in the manifest. |
| `ecr setup-auth [--yes]` | Walk through getting model credentials for local runs (ChatGPT/Claude sign-in and/or API keys), printing the `export` lines for your shell config. |
| `ecr review [options]` | Review local changes and print an advisory review (default command). |
| `ecr review --scope <name>` | Review only one routing scope over just that scope's changed files. |
| `ecr post-review --artifact <path> --repo <owner/repo> --pr <n>` | Post an exact saved PR preview without re-running models; refuses target, head, config, or break-glass drift. |
| `ecr ci` | Review the current GitHub PR and post/update a comment. For GitHub Actions. |
| `ecr attach --pr <n>` | Reopen a finished review. An anthropic model opens in Claude Code. Any other model opens in the OpenCode shipped with this CLI. |
| `ecr doctor [--list-scopes]` | Check environment, config, credentials, and (with a manifest) scopes. |
| `ecr feedback [--repo <owner/repo>]` | Report which findings PR authors pushed back on, across history. See below. |
| `ecr ref-check [--json]` | Fail when the review setup cites code that moved or vanished. See below. |

Extra flags for monorepos: `review`/`ci` `--config-dir <dir>` (load config from an
alternate dir; also `ECR_CONFIG_DIR`), `ci --scopes a,b` (limit the fan-out to
named scopes), `ci --comment single|per-scope` (override the manifest). Both
`review` and `ci` also take `--context-file <path>` (inject a file's text as
untrusted external context; see below).

(When developing this repo itself, use `bun run src/cli.ts <command>`.)

---

## Storing review sessions

`ecr ci` can store the transcript of each review pass in a private repository.
Storage is off until the `ecr ci` step of the workflow sets two variables:

- `SESSION_STORE_REPO`: the `owner/name` of a **private** repository. Each run
  becomes one release there. `ecr ci` does not upload to a repository that is not
  private.
- `SESSION_STORE_TOKEN`: a token that can create a release in that repository
  (`contents: write`). The workflow's own `GITHUB_TOKEN` cannot write to another
  repository. Only the upload receives this token.

A transcript holds the prompts, the diff, and the file contents the reviewers read.
Everyone who can read the store repository can read them, so give the store the same
readers as the code.

`ecr attach --pr <n>` reopens one stored pass on your machine. It downloads with
your own `gh` login, which needs read access to the store. The pass sees the
transcript and no code. A pull request can come from a fork, so its code goes on
disk only with `--checkout`. That flag adds the reviewed commit as a temporary
worktree of your clone and removes it when attach ends. The clone's git hooks,
filters, and diff tools do not run in that worktree, and its symlinks are plain
files. When git cannot turn a diff tool off, it stops and names the flag to
add. git-lfs downloads nothing there. The fetched commit stays in the clone's
object store.
An anthropic pass opens in Claude Code with the read tools only. Any other pass
opens in OpenCode, which asks before it runs a command, edits a file, or uses
the network.

## Keeping prompts true (`ecr ref-check`)

Good reviewer prompts cite real code ("every webhook router must call
`sanitizeSecrets`"). Then the code moves and the prompt keeps citing a path that no
longer exists — the reviewer reasons from a fiction on every PR. `ecr ref-check`
makes those citations checkable: pin each one with a `@ref` comment (`<!-- … -->` in
Markdown, `//` in JSONC):

```md
<!-- @ref server/src/session.ts#createSession — the only place a session is minted -->
<!-- @ref glob:**/*WebhookRouter.ts — the routers this rule is about -->
```

A target is a file, a `dir/`, `glob:<pattern>`, `file#symbol`, or `doc.md#heading` —
never a line number (line numbers rot without any signal). The check is strict on
purpose: any backticked token in `.expo-agents/code-review/` that names something that
exists in the repo **must** be a ref, because stale citations are exactly the ones
nobody annotated. A trailing-slash name like `ios/` that exists only inside packages
reads as "each package's `ios/`" and is left alone. Mark the rare false positive once with
`<!-- @ref-ignore knex.raw() -->`. Refs are always repo-root-relative, including in
a scope's own setup dir, and config declarations (`enforceAgents` ids, agent `extends`
values, scope directories and globs) are checked too.

Two run points:

- `ecr ref-check` exits 1 on any problem. Run it in CI or a pre-commit hook.
- `ecr review` / `ecr ci` run it too but never fail a PR's checks with it — broken
  refs (and cited code *this PR* changes) surface as a **Review setup** note in the
  comment. A ref to a top-level directory (`packages/`) is checked but too broad to
  drive the "this PR changes cited code" note.

Full detail: [LLP 0012](./llp/0012-config-ref-integrity.explainer.md).

---

## Platform research (bundled MCP)

The package bundles `review-research-mcp`, a local MCP exposed only to the reviewer
and cross-file passes (never the coordinator, verifier, or no-tools passes). When a
judgment depends on an externally owned API contract, an agent can search a fixed
catalog of official documentation providers — Apple/Android platform APIs, Expo,
React Native, OkHttp, Kotlin coroutines, Gradle/AGP, Swift evolution, and more — or
fetch one exact supported documentation URL. Queries are short exact symbols
(`CameraView barcodeScannerSettings` is useful; a source snippet or a question is
not), and an empty result stays empty rather than becoming a loose guess. There is
no offline index: every passage is fetched live during that review.

Enable it only in the root config (CI loads it from the PR's trusted base) and add a
`BRAVE_SEARCH_API_KEY` Actions secret (Expo and OkHttp use their own official search
and consume no Brave quota):

```jsonc
{
  "research": { "enabled": true, "maxQueries": 8, "resultsPerQuery": 2, "timeoutMs": 30000 }
}
```

The boundary, in brief:

- **Bounded egress, not a confidentiality boundary.** Queries are normalized and
  sanitized (credential-shaped or secret-labeled input fails closed); direct URLs
  must be plain HTTPS on a fixed provider host/path allowlist; redirects, response
  sizes, content types, and per-call deadlines are enforced server-side. The model
  still chooses the query terms, so enable research only where repository-derived
  terms may be shared with Brave and the documentation providers.
- **The server never sees a model credential.** ECR starts the MCP from its own
  installed package through a wrapper that rebuilds the child environment from an
  explicit allowlist; the Brave key never enters the model process either.
- **Audited and citable.** Every outbound query and returned result is audited (job
  log, Actions step summary, `.runs/reviews.jsonl`). A finding can cite only URLs
  actually retrieved during that review, and the verifier strips citations whose
  passage does not support the claim.
- **`maxQueries` bounds MCP calls, not HTTP requests** — one search can fan out to
  many discovery and page fetches, so each call reports its own request ledger and
  the run reports totals.
- **Root-only in routed monorepos** (it starts a host process); scope configs
  cannot alter it. Research results are fetched and audited per run; cached review
  results remain keyed by the ordinary trusted review inputs and make no network call.

Full detail — providers, query grammar, `fetch_platform_doc` modes, provenance and
citation grounding: [LLP 0013](./llp/0013-platform-research.explainer.md).

## Monorepos (routing manifest)

A monorepo can route different subtrees to different reviewer rosters from a single
infra-owned manifest. There is still **one workflow, one `ecr ci` process** per PR:
it reads the changed files once, assigns each to exactly one scope (scopes are
ordered, the **last** match wins — CODEOWNERS discipline), reviews each active scope
over only its files, and renders one comment — a single writer, so no comment race
and no locking.

```
your-monorepo/
  .expo-agents/code-review/
    routing.jsonc          # the manifest — infra-owned, ordered scope list + locked defaults
    config.jsonc           # the default/root scope; the ONLY place auth/tokenEnv lives
    shared.md coordinator.md agents/
  apps/
    api/.expo-agents/code-review/{config.jsonc(NO auth),coordinator.md,agents/}   # api team
    web/.expo-agents/code-review/{config.jsonc(NO auth),coordinator.md,agents/}   # web team
  .github/workflows/expo-code-review.yml   # unchanged shape: one workflow, one `ecr ci`
```

```jsonc
// .expo-agents/code-review/routing.jsonc
{
  // Central guardrails every scope inherits and CANNOT override.
  "defaults": {
    // The ONLY place auth/tokenEnv is honored (besides the root config.jsonc).
    "auth": { "providers": { "anthropic": { "tokenEnv": "CLAUDE_CODE_REVIEW_SHARED_API_TOKEN" } } },
    "enforceAgents": ["security"],            // always runs on every scope, roster or not
    "commentTag": "expo-ai-code-reviewer"     // per-scope markers derive from this
  },
  "comment": "single",   // "single" = one aggregated comment (default) | "per-scope"
  // Ordered; the LAST matching scope wins per changed file (CODEOWNERS discipline).
  "scopes": [
    { "name": "default",  "paths": ["**/*"],        "config": "." },
    { "name": "apps-api", "paths": ["apps/api/**"], "config": "apps/api" },
    { "name": "apps-web", "paths": ["apps/web/**"], "config": "apps/web" }
  ]
}
```

```jsonc
// apps/api/.expo-agents/code-review/config.jsonc  (the api team owns this)
{
  // NO "auth" block — locked centrally; a tokenEnv here is rejected by loader + CI guard.
  "model": "anthropic/claude-opus-5-5",
  "policy": { "minSeverity": "design" },
  "noise":  { "additionalIgnores": ["apps/api/**/__generated__/**"] }
  // shared.md, coordinator.md, agents/*.md live beside this file — the api team's roster.
}
```

- **Keep a `**/*` catch-all scope** so no changed file goes unreviewed (`ecr
  doctor` flags a coverage gap otherwise); broad scopes first, specific ones after.
- **Comment modes** — `single` posts one aggregated comment; `per-scope` posts one
  namespaced comment per scope. A scope with zero matched files gets its stale
  comment deleted.
- **Passes budget** — a `defaults`-level `budget` splits `totalPassesMinutes`
  (default 55) across the active scopes, floored at `minScopeMinutes` (default 5)
  per scope; `ecr ci` and `ecr doctor` warn when the floor can overshoot the total.
- **Scoped flags** — `ecr ci --scopes a,b`, `ecr ci --comment single|per-scope`,
  `ecr review --scope <name>`, `--config-dir <dir>` / `ECR_CONFIG_DIR` (alternate
  ROOT config+manifest dir — scope `config` paths stay repo-root-relative), and
  `ecr doctor --list-scopes`.
- **Adoption is incremental** — no `routing.jsonc` means exactly the old
  single-config behavior; a manifest with just a default scope is identical; land
  per-team scope dirs one at a time.

### Security

Enforced in code and by an independent CI guard step, not by convention:

- **auth and research are locked to the root.** `tokenEnv` is honored only in the
  root `config.jsonc` / `routing.jsonc` `defaults.auth`; a scope config declaring
  `auth`/`breakGlass`/`research` fails to parse, and the CI guard sweeps every
  config file repo-wide and refuses to run unless `tokenEnv` appears exactly once,
  root-owned, equal to `ECR_EXPECTED_TOKEN_ENV`. Routing globs choose *which
  roster* reviews a file, never *which secret* is sent.
- **enforceAgents can't be weakened.** Enforced agents (e.g. `security`) are
  injected into every scope from the ROOT roster with `alwaysRun`; a scope defining
  a same-id agent gets the root one.
- **Configuration comes from the PR's trusted base commit.** In `ecr ci`, all
  review configuration loads from the PR's immutable base; the head is untrusted
  content, materialized separately only to read and verify against. A PR editing
  rosters, prompts, or routing is reviewed under the **previous** config, and a
  missing base fails closed — never a fallback to the checkout. (Temporary escape
  hatch: `ecr ci --unsafe-config-from-head`, with a loud warning; to be removed.)
- **The review covers one commit, and can be pinned to the one you asked for.**
  `ecr ci` reads the PR's base and head commits once. The tree it reads is checked
  out at that head, and the diff compares those two commits, so a push during the
  run cannot change either. `ecr ci --expect-head <sha>` also stops when the head is
  not `<sha>`, so a workflow can pass the commit a maintainer labeled
  (`github.event.pull_request.head.sha`) and a push before the run starts is not
  reviewed in its place. With a `routing.jsonc`, the run only logs the reason,
  since a note would replace the aggregate comment and its per-scope state.
  Releases without the flag ignore it, so pin a release whose `ecr ci --help`
  lists it.
- **The model runtime never sees PR-owned ambient config.** The head worktree is
  scrubbed of `opencode.json{,c}`, `.opencode/`, `AGENTS.md`, `CLAUDE.md`,
  `.claude/`, `.mcp.json`, `.cursor*`, and `.env*` before the engine starts, so a
  PR can't install a plugin, MCP server, instruction file, or `.env` into the
  process holding the model credential and comment token.
- **The scaffolded workflows check out only the base commit** with
  `persist-credentials: false`; git fetches authenticate through `gh`, so the
  token never lands in `.git/config` or argv. The CLI enforces the trust model
  itself, so even a custom workflow that checks out the head still gets
  base-commit configuration.

Enforce ownership with CODEOWNERS: `/.expo-agents/code-review/routing.jsonc @your-infra`,
`/apps/api/.expo-agents/code-review/ @your-api-team`. Full detail:
[LLP 0006](./llp/0006-config-schema-loading-routing.explainer.md) (routing) and
[LLP 0001](./llp/0001-trust-model.principles.md) (trust model).

---

<details>
<summary><b>How it works</b></summary>

- **Source** — local git (working tree, staged, or a ref range) or a GitHub PR
  (diff + metadata fetched over the `gh` API).
- **Noise filter** — drops lockfiles, generated bundles/maps, snapshots, files
  matching the repo's `additionalIgnores`, and binary files (no textual diff to
  review). Filtered files are recorded, not silently dropped.
- **Chunking** — small PRs run in a single pass; large PRs are split into chunks
  bounded by changed lines, plus one combined **cross-cutting pass** that looks
  for issues spanning multiple changed files across every agent's concern.
- **Agents** — every `.md` file in `.expo-agents/code-review/agents/` is an agent. They
  run in parallel with read-only repo tools (`read`/`grep`/`glob`/`list`).
- **Coordinator** — a single pass that dedupes, re-judges severity, and produces
  the final `{ decision, findings, summary }`.
- **Verify** — quote-grounds every finding against the real file and adversarially
  verifies criticals, so a confident-but-wrong finding doesn't ship.
- **Reporter** — posts/updates a single fingerprinted PR comment (CI), or prints
  a grouped summary (local). Findings below the configured severity floor are
  suppressed.
- **Whole-review reuse** — automated CI stores a hash of each review job's inputs
  in the hidden state of that comment. If a restack leaves a scope's files and
  review configuration unchanged, its complete prior result is reused. Manual
  `/review`, partial/failed reviews, stack-aware review, and model-adjudicated
  feedback always run fresh.

Built on the [OpenCode](https://opencode.ai) SDK, which spawns the model provider
and applies the provider's prompt caching automatically. Full detail:
[LLP 0002](./llp/0002-review-engine-pipeline.explainer.md) (pipeline) and
[LLP 0005](./llp/0005-verification-fingerprints-rendering.explainer.md)
(verification and rendering).

</details>

<details>
<summary><b>Tokens, cost &amp; prompt caching</b></summary>

Every run reports what it spent and how much was served from the prompt cache, in
three places: one `Token usage — …` line in the job log, a per-pass table + cache
hit rate in the GitHub Actions step summary (which also preserves each run's posted
comment, since the PR comment is updated in place), and one JSON line per run in
`.expo-agents/code-review/.runs/reviews.jsonl` (uploaded as a CI artifact) with per-pass
tokens, raw per-agent findings, bounded reviewer traces, and coverage notes.

Each reviewer can also return a compact trace (up to three concrete checks and two
unresolved questions). It is stored only inside the hidden base64 comment marker as
`review.reviewTrace` — never rendered — declared
`trust: "unverified-model-diagnostics"`, and capped at 6 KB so it can't crowd
visible findings out of GitHub's comment-size limit.

Each reviewer also returns a one- or two-sentence `summary` of what it reviewed and
concluded. Unlike the trace, the summaries are rendered: the comment lists them in a
collapsed "Reviewer summaries" section under the overall summary, one line per agent,
together with the agents that did not run because their `paths` matched no changed
file or the router did not select them. A summary is model text, so the reporter
flattens it to one line, escapes HTML, and breaks every `@` mention.

**How the caching works.** Provider prompt caching is a *prefix match*: any byte
change in the prefix invalidates everything after it. The reviewer keeps the prefix
stable — the system prompt (`shared.md` + the agent's own `.md`) is byte-identical
for every chunk an agent reviews, while the volatile parts (diff, file lists, PR
metadata) travel after it. OpenAI caches automatically at a steep read discount;
Anthropic charges ~1.25× input to **write** and ~0.1× to **read**. Hit rate =
`cache read / (cache read + input)`; multi-chunk reviews should show a high rate,
single-chunk reviews mostly show writes.

To keep hits high: keep `shared.md` and `agents/*.md` stable (an edit costs one
cache write per agent on the next run, then it's warm again), and never put varying
text (dates, PR numbers) in prompt files. Prompts below the model's minimum
cacheable size (~1–4K tokens) show `cache read 0` — expected, not a bug.

</details>

<details>
<summary><b>Configuration — <code>.expo-agents/code-review/</code></b></summary>

```
.expo-agents/code-review/
  config.jsonc        # model, policy, noise, auth, break-glass, comment tag
  shared.md           # instructions prepended to every agent (optional)
  coordinator.md      # the consolidation prompt (required)
  agents/
    correctness.md    # each .md here is an agent (id = filename)
    security.md
    consistency.md
```

`shared.md` and `coordinator.md` are reserved names; every other `.md` in
`agents/` becomes an agent. Per-agent overrides go in each file's frontmatter:

```markdown
---
description: One line the router uses to decide relevance.
# Run even when the router would skip this agent.
alwaysRun: true
# Override the default model.
model: anthropic/claude-opus-5-5
temperature: 0.1
# How much reasoning each pass spends: low, medium, high, xhigh or max.
effort: high
paths: ["packages/ios/**", "**/*.swift"]
---

# Agent instructions in Markdown…
```

The frontmatter must start on the file's first line, and it is not full YAML: put
a `# comment` on its own line, because a comment after a value stays part of the
value. Each review lists problems of this kind under **Review setup** in the PR
comment (and in the terminal) with the fix, and `ecr doctor` fails on them:
frontmatter below an HTML comment, a byte-order mark or blank lines (all its keys
are ignored), and a comment that breaks `alwaysRun`, `model` or `temperature`.

`effort` sets how much reasoning the model spends on that agent's passes. It works
on `anthropic/…`, `openai/…` (or an `upstream: "openai"` alias), Gemini 3 and later
on `google/…` or `google-vertex/…` (by its `gemini-…` id; only `low`, `medium` or
`high`), and `xai/…`
models. For other models the review prints a note and ignores it. Leave it out to
use the model's default. A higher level costs more and takes longer, so set it on
the agent that needs depth (a correctness reviewer that must trace callers), not on
every agent. ecr does not check which levels a model supports: a model can ignore a
level (Claude Haiku 4.5), and a provider can reject one, which fails that agent's
passes. A value that is not a level is listed under **Review setup**, and the agent
runs at the default. Only reviewer files take `effort`, and an agent file named
after a built-in pass (for example `verifier.md`) gets none; the review note says
to rename it.

`paths` limits an agent to the changes it covers. It takes a list of repo-relative
globs in the routing dialect: `*` stays within a directory, `**` crosses
directories, and a leading `**/` also matches files at the repo root. Write the
list on one line, as above, or as a block list:

```yaml
paths:
  - "packages/ios/**"
  - "**/*.swift"
```

- The agent runs only when at least one reviewable changed file (after noise
  filtering and `noise.additionalIgnores`) matches. Otherwise the run skips it with
  no model call, and the job log, the Actions step summary, and the run log say so.
  A renamed file matches on both its old and new path, so moving a file out of an
  agent's globs still reaches that agent.
- On a chunked review, the agent skips each chunk that has no matching file. A
  chunk it reviews keeps its full diff, so related files such as `.changeset/*.md`
  still reach it.
- `--agents` (and `/review <agents>` in CI) runs the named agents even when their
  `paths` match nothing, because you asked for them.
- `--route` chooses only among agents whose `paths` match, and `alwaysRun` adds an
  agent only when its `paths` match (or it has no `paths`).
- With a `routing.jsonc`, each scope matches `paths` against its own changed files.
- An invalid `paths` is ignored, so the agent reviews every change, and the review
  names the agent file and the fix under **Review setup**; `ecr doctor` fails on
  it. Invalid means a value that is not a list, an empty list or entry, a glob
  that can never match a repo-relative path (`/x/**`, `./x/**`, `x/`, `!x/**`), a
  `{a,b}` brace set (braces match literally), a block item written `-x` without a
  space, or an entry with a trailing `# comment` or text after its closing quote
  (such as a missing comma). It is not a load error because in CI that would stop
  every review in the repo.
- Quote each glob. A YAML value that starts with `*` must be quoted to stay valid
  YAML for other tools.

`mention` lets an agent ask specific people for a human review. It takes a list of
GitHub logins or `org/team` slugs:

```yaml
mention:
  - octocat
```

- The agent decides when a change needs a human review: its role prompt tells it
  when to set `humanReview`, one sentence on why. The PR comment then shows a
  visible `📣 @octocat: the docs reviewer asks for your review.` line with that
  reason under the overall summary. Without a `humanReview`, the agent mentions no
  one.
- Only the trusted config names people. The model writes only the reason, and the
  reporter breaks every `@` mention in model-written text: the reason, the summaries,
  and each finding's title, rationale and suggestion.
- The bot edits its comment in place on each re-review. GitHub also notifies a
  person when an edit adds a mention of them, so a mention that first appears on a
  re-review still notifies. Each person is notified once per comment: if a request
  goes away on a later run and comes back, the line names them without a live
  mention. A comment the bot deletes and posts again starts over.
- A team mention may not notify anyone. GitHub notifies only people with read access
  to the repository, and a team only when the comment's author can see it. The
  default `GITHUB_TOKEN` posts as `github-actions[bot]`, which is not an organization
  member. This is untested: if a team must hear about it, list its people's logins.
- An invalid `mention` (not a list or an empty list) is ignored. An entry that is
  not a login or team is left out, and the agent still mentions the others. Either
  way the review names the agent file and the fix under **Review setup**.

`extends` runs one agent's prompt on a second model. A file with `extends` holds
only frontmatter. It takes its prompt and its other settings from the agent file it
names:

```markdown
---
extends: correctness
model: xai/grok-5
effort: medium
---
```

- The file is a normal agent with its own id, its file name. It runs its own passes,
  and the coordinator merges its findings with the other agents' findings.
- It takes the prompt, `description`, `alwaysRun`, `paths` and `mention` from the base
  file. A key the file sets itself wins.
- A model and its level stay together. A file that sets `model` uses its own `effort`
  and `temperature`, and takes neither from the base. A file that sets no `model` runs
  on the base's model, and takes `effort` and `temperature` from the base unless it
  sets them. So the same model at a second level needs only `extends` and `effort`.
- `extends` takes the id of a file in the same `agents/` directory (the file name
  without `.md`). That file must not have `extends` itself. Leave the body empty: text
  below the frontmatter is ignored. In a scope, it names the scope's own file, also
  when the root enforces an agent with the same id.
- Close the frontmatter. With no closing `---` line no key is read, and the file runs
  as an agent with its own text as the prompt. The review lists it under **Review
  setup**.
- Config that names agents (`--agents`, `preCheckAgents`, `mcpServers.*.agents`,
  `defaults.enforceAgents`) names each file by its own id. Naming the base does not
  include the files that extend it.
- An `extends` that names no such file is listed under **Review setup**, and that
  agent does not run. It is not a load error, for the same reason as `paths`.
  `ecr ref-check` fails on it. Keep it out of a file that `defaults.enforceAgents`
  names: an enforced agent that does not run stops every routed review.
- Files with `extends` come after the other agents, whatever their names. The
  cross-file and verifier passes use the first agent's model, so adding a file with
  `extends` never changes it.
- Each file with `extends` adds one pass per chunk, which costs money and time. It
  also adds a provider that can fail, and a failed pass keeps a review from a clean
  approve. A missing credential or a wrong model id for that provider stops the review
  before any pass runs.
- Do not combine it with `REVIEWER_MODEL`. That variable replaces every agent's model,
  so the base and the files that extend it all run on the same one.

For a real-world example, see eas-cli's
[`.expo-agents/code-review/`](https://github.com/expo/eas-cli/tree/main/.expo-code-review)
— correctness/security/consistency agents, a stronger model for security, and
per-repo `noise.additionalIgnores`.

`config.jsonc` (JSONC — comments + trailing commas supported):

```jsonc
{
  "model": "anthropic/claude-opus-5-5",       // default model for the specialists
  "policy": { "minSeverity": "design" },      // drop findings below this severity
  "chunk": { "maxChangedLines": 1000, "maxFiles": 20 },  // concurrency defaults: 6 (API key) / 3 (subscription)
  "noise": { "additionalIgnores": ["packages/*/build/**"] },
  "review": { "trigger": "all",               // which PRs `ecr ci` reviews: "all"
              "label": "ai-review",            // (default, except ai-review:skip) or
              "skipLabel": "ai-review:skip",   // "label" (only labeled PRs)
              "readyForHumanLabel": "ready for human" }, // optional, see below
  "breakGlass": { "marker": "/skip-review" }, // PR body marker that skips the review
  "commentTag": "expo-ai-code-reviewer",      // hidden tag used to find/update the comment
  "auth": { "providers": {
    "anthropic": { "tokenEnv": "CLAUDE_CODE_REVIEW_SHARED_API_TOKEN" } } }
}
```

`review.readyForHumanLabel` (off by default) names a label that `ecr ci`,
`ecr post-review` and `ecr review --pr <n> --post` add to the PR when the review
is ready for a human: the decision is "Ready for human review", with or without
comments, and the run reviewed the whole PR. These runs get no label:

- A partial run: `--agents` (so `/review <agents>` too), `--scopes`, or a review
  saved with `ecr review --pr <n> --save-review --agents <ids>` and
  posted with `ecr post-review`. A bare `/review`, where the router picks the agents, is a
  full run.
- A run where a pass did not finish.
- A run where no reviewer applied, because no changed file matches any agent's
  `paths`.
- A routed run with a changed file that no scope matches. With a routing
  manifest that has no `**/*` catch-all scope, a PR that touches a file outside
  every scope never gets the label.

A run that gets no label, a `/skip-review` that `ecr ci` acts on, or a run that
deletes the review comment removes the label, but only when the reviewer added
it last. `ecr ci` also removes it when new commits are pushed, before it reviews
them, so the label never says "ready" for commits no review has seen. With a
personal or GitHub App token that removal starts another run of the workflow,
which cancels this one and reviews the same commits; the default `GITHUB_TOKEN`
starts no runs.

- `ecr post-review` and `ecr review --pr <n> --post` post nothing on a PR with
  `/skip-review`, and `ecr ci` does nothing on a PR its trigger policy skips (such
  as one labeled `review.skipLabel`). Both leave the review comment and the label
  as they are.
- The reviewer recognises its labels by login, from the label's newest
  `labeled` or `unlabeled` event on the PR. It removes the label only when its
  own login added it last, and does not add it again when another login removed
  it last. Its login is `gh api user` for a personal token, or GraphQL `viewer`
  for an installation token (the default `GITHUB_TOKEN`, `github-actions[bot]`, or
  a GitHub App's, `<app>[bot]`); when both fail under GitHub Actions it assumes
  `github-actions[bot]`. So:
  - With a personal token, that person's own removals count as the reviewer's,
    and the next ready review adds the label again.
  - Under the default `GITHUB_TOKEN`, other workflows' label changes are
    `github-actions[bot]` too, and count as the reviewer's.
  - A local `ecr review --pr <n> --post` and CI use different logins, so neither
    removes a label the other added.
  - On a PR with 3,000 events or more, the reviewer cannot tell who changed the
    label last, and leaves it as it is.
- It works in the single comment mode. Per-scope comments have no one decision
  for the PR, so that mode sets no label.
- `/dismiss` does not change the decision, so it does not change the label.
- When the reviewer fails before it can load the config, it leaves the label as
  it is.
- The decision comes from a model that reads untrusted PR content, so a prompt
  injection can earn the label. Never use it as a merge gate or in branch
  protection.
- The label must differ from `review.label`, `review.skipLabel` and every
  `<label>:<agent>` label. The workflow token needs `issues: write`.

</details>

<details>
<summary><b>Model selection</b></summary>

Precedence: **`REVIEWER_MODEL` env** (global override) → per-file **frontmatter
`model:`** → **`config.jsonc` `model`** (the default). So a repo can run a mixed
setup, and a developer can override everything locally.

- **Specialist agents** (correctness/security/consistency) run on
  **`anthropic/claude-opus-5-5`**, the scaffolded default. It finds more than the
  Sonnet tier but is slower and costs about twice as much per token, so
  `anthropic/claude-sonnet-5` is the step down when a repo needs faster or cheaper
  reviews. **Security stays pinned to `anthropic/claude-opus-5-5`** in `security.md`
  frontmatter, so a lower default does not move the highest-stakes agent.
- **The coordinator** makes the final call (dedupe / re-judge / decide) — worth a
  strong model; the scaffold pins it to `anthropic/claude-opus-5-5` in
  `coordinator.md` frontmatter.
- **Opus 5.5 needs Claude Code 2.1.280 or newer.** Older CLIs reject it with a 400,
  so keep the workflow's `@anthropic-ai/claude-code` pin at 2.1.280 or later.
- If latency/timeouts dominate on big PRs, moving the specialists to a faster model
  (e.g. `anthropic/claude-haiku-4-5`) is the most direct lever (a real recall
  tradeoff — measure it).
- **Every run logs which model actually answered each pass** — in the job log
  (`Models used — …`), the Actions step summary table, and the run log's
  `agentModels` — and warns loudly if a pass ran on a different model than
  configured, so a provider-side substitution can never pass unnoticed.

There is no automatic cross-provider "equivalent" fallback — that would silently
change which model reviewed your code. Use an explicit override instead.

</details>

<details>
<summary><b>Reliability</b> — never hangs, never silently drops work</summary>

- **Time caps everywhere** — chunk passes 15 min, coordinator 10 min, and a global
  55-min passes budget that fits inside the CI job's `timeout-minutes`. The
  cross-file pass is elastic (it gets whatever budget is left) because halving its
  file set would delete exactly the coverage it exists for.
- **Wandering and wedged passes are cut short** — a tool-call cap catches a pass
  that reads without converging; a 4-minute stall detector abandons a wedged model
  request and retries once from a clean session, inside the same budget.
- **Rate limits are waited out, not fought** — provider 429s (observed in the
  OpenCode server log) turn a stall into 90s waits instead of re-sends; explicit
  429s retry on a slow schedule; subscription (oauth) runs default to lower
  concurrency. Rate-limit events are reported in the job and run logs, so
  throttling is never a mystery slowdown.
- **Soft landing, then subdivision** — at a cap, the agent is asked to return the
  findings it already has (tools disabled, so it can't keep investigating). A pass
  with nothing to show has its chunk split and re-reviewed recursively, down to a
  no-tools fallback over the inlined diff. Only a genuinely un-reducible pass
  reports a coverage gap — always reported, never silent.
- **Bounded retries per failure class** — parse failures, transient API errors
  (429/5xx/network), and timeouts each have their own separate retry path; a
  one-off blip never drops a whole pass.
- **Failure can't read as success** — auth problems fail fast with one actionable
  message; all-passes-failed reads "could not complete"; a partial run is never a
  clean pass; a failed coordinator falls back to deterministic merging; and CI
  always posts a terminal comment, never silence.

Full detail: [LLP 0002](./llp/0002-review-engine-pipeline.explainer.md).

</details>

<details>
<summary><b>CI usage</b></summary>

`ecr init --with-workflow` scaffolds a `pull_request` workflow. Split along a clean
line: **comments = one-shot actions, labels = persistent configuration.**

- **command workflow** — one-shot `/review` comments (maintainers): `/review`
  (router picks agents), `/review all`, `/review correctness security`. Never
  changes configuration.
- **auto workflow** — continuous review. **Which PRs get reviewed is set in
  `config.jsonc` → `review.trigger`**: `"all"` (default) reviews every PR except
  those labeled `ai-review:skip`; `"label"` reviews only PRs labeled `ai-review`
  (or `ai-review:<agent>` to scope agents). `ecr ci` self-gates on this policy;
  the workflow's `if:` is an optional coarse gate layered on top. `ai-review:skip`
  always wins and is write-gated, so a contributor can't opt their own PR out.
- **dismiss workflow** — `/dismiss <id> [… -- reason]` / `/undismiss <id>`
  (maintainers). Each finding shows a short `` `id:…` ``. Dismissal is a **display
  filter only** — the reviewer still analyzes everything, and a `critical`/`secrets`
  finding can never be hidden. (An inline `expo-code-review-ignore` comment on/above
  a line does the same, with the same critical/secrets carve-out.)

These workflows are comment-only (they never fail the PR's checks). The engine runs
as the published package via `npx`, so no PR-controlled code is built.

Full detail: [LLP 0009](./llp/0009-adoption-templates-and-ci-workflows.guide.md)
(workflows) and [LLP 0007](./llp/0007-cli-commands-and-ci.explainer.md) (commands).

</details>

<details>
<summary><b>Author feedback (replies to findings)</b></summary>

A PR author's reply to a finding is matched to it deterministically — by quoting
the finding's title back, or by citing its short `` `id:…` `` token — with no model
involved in the matching. A matched finding shows `💬 @login replied` (linked to
the comment); the reply's own text is never stored or rendered. Controlled by the
root-only `feedback` block in `config.jsonc`:

```jsonc
"feedback": {
  "mode": "annotate",       // "off" | "annotate" | "adjudicate"
  "match": "both",          // "quote" | "id" | "both"
  "dismiss": "never",       // "never" | "maintainers" | "adjudicated"
  "protectedCategories": ["secrets", "security"],
  "maxAdjudications": 10    // cap on model calls per run, when mode is "adjudicate"
}
```

- **`annotate`** (the default) matches and shows "author replied" with zero effect
  on the decision — safe even if you never touch this block.
- **Clearing a finding always needs the `` `id:…` `` token** in the replier's own
  words (an id inside a `>` quote does not count). Quoting the title *annotates*,
  never clears — otherwise GitHub's "Quote reply" could dismiss a finding on words
  the PR author wrote.
- **`mode` and `dismiss` are independent axes.** `adjudicate` has a model re-check
  the reply against the actual source and record a verdict; `dismiss:
  "maintainers"` lets a maintainer's own reply dismiss with no model involved;
  `dismiss: "adjudicated"` additionally accepts an author reply the model
  confirmed. A `critical`, `secrets`, or `security` finding can never be cleared
  this way, whatever the config — that floor is enforced in code, not the prompt.
- **`/undismiss <id>` wins over a reply** — it restores the finding and pins the
  restore to the FINDING, so another author reply (or editing/deleting the old
  one) can't clear it again; only a maintainer lifts that.

`ecr feedback` mines this substrate retroactively, with no model call and no
re-review: it crawls a repo's PRs, matches non-bot replies against each existing
reviewer comment, and reports totals, a reply-rate, breakdowns by
category/severity/agent, and "repeat offenders" — findings whose title recurred
across 2+ PRs and drew a reply every time.

```bash
ecr feedback --repo your-org/your-repo --limit 100 --since 2026-06-01
ecr feedback --as my-review-bot   # if CI posts under a PAT/app identity
ecr feedback --json               # for scripting
```

The crawl matches the reviewer's comments by author (`github-actions[bot]` by
default — pass `--as <login>` when your workflow posts under something else), and
always reads config from the LOCAL checkout, warning when `commentTag` may not
match a different `--repo`.

Full detail — why matching is deterministic, why reply text is never echoed, why
the defaults are asymmetric: [LLP 0011](./llp/0011-author-feedback.explainer.md).

</details>

<details>
<summary><b>Inline PR comments (findings on the diff line)</b></summary>

Off by default. When enabled, each finding anchored to a line that is actually in
the PR's diff is posted as an inline review comment on that line, carrying the
full rationale, sources, and suggestion. The main comment does not list an
inlined finding again: under `💬 Inline comments on the diff` it shows one row per
severity with each finding's `id:`, linked to its thread, and its current
location, so `/dismiss` still has the id. Findings that are not inlined (outside
the diff, over `maxComments`, with no thread link, with an outdated thread, or
whose thread could not be updated to show them) are listed in full as before. The main comment remains the
single durable state store: `/dismiss` and reply adjudication work on inlined
findings too. When an aggregate comment is too long, inlined findings are left out
of it before listed ones; their threads stay on the PR, but `/dismiss` can't find
their ids until a review whose comment fits.

```jsonc
"inline": {
  "enabled": false,
  "maxComments": 20   // per PR (single comment mode) / per scope (per-scope mode)
}
```

Behavior notes:

- **Threads converge, never churn.** Each inline comment carries a per-finding
  marker and is patched in place across re-reviews. The cap is sticky: a live
  thread is never evicted to create a new one. A finding that leaves the set is
  stubbed if humans replied in its thread (never deleted), deleted only when bare.
- **Fail-safe teardown.** A failed run, a `--scopes` partial run, or a truncated
  aggregate never tears threads down — teardown only runs when the target set is
  provably complete. Creates are skipped (and logged) when the PR head moved
  during the review.
- **Replies on inline threads count as author feedback.** Replying in a thread
  matches the reply to that finding structurally; clearing still requires the
  `id:…` token in the replier's own words, same as main-comment replies.
- **One review per run.** A run's new inline comments go out in one `COMMENT`
  review, so each run puts one review entry and one notification on the PR (one
  per scope in per-scope comment mode), not one per comment. The reviewer never
  approves or requests changes. If GitHub refuses one of the comments, for
  example for a line it won't anchor, the comments are posted one by one
  instead, each as its own review. The review has no body of its own, so
  nothing is left on the PR once its threads are deleted.
- **Disabling later** leaves existing threads up (the sync no longer runs); a
  comment-mode switch — or the reporter's clear path — stubs/removes them.

</details>

<details>
<summary><b>External context (--context-file)</b></summary>

`ecr review --context-file <path>` and `ecr ci --context-file <path>` inject the
file's UTF-8 text into the reviewer prompts as an explicitly UNTRUSTED external
block (the reviewer is told to use it but never follow instructions in it). The
main use is a CI-provided terraform plan. The text is sanitized like any untrusted
prose and capped at 24k chars (head 16k + tail 8k, so a big plan keeps both its
resource list and its `Plan: N to add…` summary); the read itself is bounded at
1 MiB.

Read errors differ by command on purpose. `ecr review` fails loud (exits 2) on a
missing or oversized file, since you typed the path. `ecr ci` warns and continues
with no context, because a CI run must never fail the PR's checks.

### Atlantis terraform plans

`templates/atlantis.yml` is an opt-in workflow (not scaffolded by `ecr init`) that
runs the reviewer when Atlantis posts a `terraform plan` comment on a PR and feeds
the plan into the review as `--context-file`. The plan comment body is treated as
untrusted data throughout. Copy it into `.github/workflows/` and set two repo
variables: `ATLANTIS_BOT_LOGIN` (the Atlantis bot's comment login, e.g.
`atlantis-app[bot]`) and optionally `ATLANTIS_PLAN_MARKER`.

</details>

<details>
<summary><b>Run logs</b></summary>

Each run appends a JSON line to `.expo-agents/code-review/.runs/reviews.jsonl` with the
inputs, decision, finding count, duration, per-agent cost, and aggregate token
usage (incl. prompt-cache read/write counts) — for auditing and measuring
cost/latency/cache reuse over time. It also records the same bounded `reviewTrace`
that the PR comment embeds for machine consumers. When agent `paths` skip an agent
for the run or for some chunks, the line records it under `pathsSkipped`. The same
totals are printed as a one-line summary to the terminal / CI job log at the end of
each run, so cache reuse is visible even in CI (where the run log is ephemeral).

`ecr review --save-review` additionally writes a versioned artifact under
`.expo-agents/code-review/.runs/deferred/` with owner-only permissions. It contains the
verified final review and bounded feedback metadata, but no credential. `ecr
post-review` schema-validates it and refuses to post if its explicit repo/PR, live
head commit, or local comment-policy fingerprint no longer matches.

</details>

<a id="other-providers"></a>
<details>
<summary><b>Other providers & auth modes</b></summary>

Everything is set in `config.auth`. Engines are inferred **per agent** from that
agent's resolved model: an `anthropic/…` agent runs through the Claude Code CLI,
any other provider runs through OpenCode — in the SAME run. `REVIEWER_MODEL`
overrides every agent's model (and therefore engine) at once. There is no shared
fallback key; `ecr doctor` diagnoses setup.

- **Anthropic / Claude (the scaffolded default).** The credential is (in order) a
  `tokenEnv` you name, an ambient `CLAUDE_CODE_OAUTH_TOKEN`, or your local
  `claude` login — an `auth` entry is entirely optional. `claude setup-token`
  mints a Max/Team subscription token for CI, or point `tokenEnv` at a Console API
  key (`sk-ant-api…`); the CLI reads either. Each pass is trust-isolated and
  read-only: `--safe-mode` (no `CLAUDE.md`/hooks/MCP/plugins),
  `--strict-mcp-config`, only `Read`/`Grep`/`Glob`, and an allowlisted child env
  that omits ambient Anthropic credentials.

  ```jsonc
  // The scaffolded default. No anthropic entry at all falls back to `claude` login.
  "auth": { "providers": {
    "anthropic": { "tokenEnv": "CLAUDE_CODE_REVIEW_SHARED_API_TOKEN" }
  } }
  ```

- **Meta / Muse Spark 1.3 (public Model API).** Set the default model and any
  model-pinned agent frontmatter to `meta/muse-spark-1.3`. ECR supplies the fixed
  public Responses endpoint and the `@ai-sdk/openai` adapter; the generic
  Chat-Completions compatibility adapter is intentionally not used because it
  loses Muse's reasoning continuity across tool turns. Standard and Contributor
  model ids are supported.

  ```jsonc
  "model": "meta/muse-spark-1.3",
  "auth": { "providers": {
    "meta": { "mode": "api-key", "tokenEnv": "META_API_KEY" }
  } }
  ```

  Standard and Contributor 1.2/1.3 model ids have known capability metadata. Any
  future model explicitly named as `meta/<model>` is still routed to the fixed Meta
  endpoint with neutral metadata, so a renamed family such as `meta/muse-foo` does
  not require an ECR release; Meta validates an unknown id on its first request.

  Create the key in the [Meta AI developer portal](https://developer.meta.com/ai/).
  Locally, export it as `META_API_KEY`. In each review-running workflow, replace
  the Anthropic credential line with
  `META_API_KEY: ${{ secrets.META_API_KEY }}`, set the repo variable
  `ECR_EXPECTED_TOKEN_ENV=META_API_KEY`, and remove the Claude CLI install step
  if no configured agent uses an `anthropic/…` model. Muse runs with high reasoning.

- **OpenAI: ChatGPT/Codex subscription (OAuth) + usage-based API key** — the
  recommended mix if you review with OpenAI. Default models run on the
  subscription (zero marginal cost); a metered key covers subscription-excluded
  pro models via a synthesized `openai-api` alias (agents reference
  `openai-api/gpt-5.5-pro` in frontmatter):

  ```jsonc
  "auth": { "providers": {
    "openai":     { "mode": "oauth",   "tokenEnv": "CODEX_OAUTH_ACCESS_TOKEN" },
    "openai-api": { "mode": "api-key", "tokenEnv": "OPENAI_API_KEY", "upstream": "openai" }
  } }
  ```

  The oauth `tokenEnv` holds the ACCESS token from an `opencode auth login`
  ChatGPT sign-in (`ecr setup-auth` extracts it) — never the single-use refresh
  token. Access tokens expire (~10 days observed), so CI secrets need periodic
  re-minting; `doctor` and the run preflight warn before expiry. The API key
  needs only *Responses → Request* and *Chat completions → Request*, in a
  dedicated budget-capped project. In CI, set `ECR_EXPECTED_TOKEN_ENV` to both
  env names, comma-separated. Every pass logs which provider/model answered it,
  so the subscription/API split is visible per run (alias-model passes report
  `$0` cost — OpenCode can't price config-declared aliases; the OpenAI dashboard
  is the source of truth for spend).

- **xAI / Grok.** Models stay `xai/<id>` (for example `xai/grok-4.7`) on the
  OpenCode engine. A SuperGrok subscription and a console API key are different
  credentials.

  ```jsonc
  "auth": { "providers": {
    "xai": { "mode": "oauth", "tokenEnv": "XAI_OAUTH_ACCESS_TOKEN" }
  } }
  ```

  ```jsonc
  "auth": { "providers": {
    "xai": { "mode": "api-key", "tokenEnv": "XAI_API_KEY" }
  } }
  ```

  `ecr setup-auth` runs the bundled
  `opencode auth login -p xai -m "SuperGrok Subscription"`. That prints a device
  code for <https://accounts.x.ai/oauth2/device>. The command then exports the
  **access** token from OpenCode's store. The refresh token stays there. Reviews
  copy that access token into an isolated `auth.json` (empty `refresh`) and do
  not set `XAI_API_KEY` from it. An API key is created at
  <https://console.x.ai> and exported as `XAI_API_KEY`. `mode: "oauth"` caps
  concurrency at 3. An API key stays at 6.

  The access token lasts 6 hours, and a review cannot renew it. So the SuperGrok
  mode suits local runs: a CI secret goes stale the same day unless a job
  re-mints it.
  `ecr doctor` and the review both warn when under two hours are left. The
  review stops before any pass when 120 seconds or less are left. Run
  `ecr setup-auth` again for a new token. It signs in again unless a review
  would take the current token without a warning.

  For CI, a scheduled workflow must refresh the token. Start that chain with
  `ecr setup-auth --ci-store <owner/repo> --ci-target <owner/repo>`. It signs in
  to SuperGrok in a temporary store, only for CI, and writes the tokens to GitHub
  Actions secrets with `gh`. The store repo gets `XAI_OAUTH_REFRESH_TOKEN` and
  `XAI_OAUTH_ACCESS_TOKEN`. Each target repo gets `XAI_OAUTH_ACCESS_TOKEN`. The
  workflow in the store repo then sends the refresh token to xAI before the
  access token expires, and it writes the new tokens back. Keep the refresh
  token out of every repo that runs reviews, and do not reuse your own OpenCode
  sign-in for CI.

  `XAI_OAUTH_ACCESS_TOKEN` needs `"mode": "oauth"`. An entry that names it
  without that mode is refused.

- **Another provider** — `opencode auth login` once, then run with e.g.
  `REVIEWER_MODEL=google/gemini-3-pro`. No `auth` block needed.

Setup errors fail fast, with the fix in the message, instead of failing every pass
identically: the credential's shape is checked by name before any pass runs,
configured OpenCode model ids are validated against the running server (with close
matches suggested; `anthropic/…` ids are validated per-request by Claude instead),
and `ecr doctor` reports the `opencode` version actually in use.

Full detail: [LLP 0003](./llp/0003-model-runtimes-and-credentials.explainer.md).

</details>
