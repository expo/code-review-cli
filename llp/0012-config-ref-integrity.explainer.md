# LLP 0012: Review-Setup Ref Integrity

**Type:** Explainer
**Status:** Active
**Systems:** Engine, CLI
**Author:** Philippe Loulidi / Claude
**Date:** 2026-08-03
**Related:** [LLP 0006 Config Schema, Loading, and Routing](0006-config-schema-loading-routing.explainer.md), [LLP 0007 CLI Commands and CI](0007-cli-commands-and-ci.explainer.md), [LLP 0009 Adoption Templates and CI Workflows](0009-adoption-templates-and-ci-workflows.guide.md)

A repo's reviewer prompts are full of citations into its own code: "the only session
entry point is `server/www/src/utils/session.ts`", "every webhook router must call
`sanitizeSecretPatterns`". Those citations are load-bearing — they are how a prompt
carries repo knowledge the model does not have — and nothing kept them true. Code
moves, symbols get renamed, and the prompt keeps citing a path that no longer exists.
The reviewer then reasons from a fiction, silently, on every PR.

`ecr ref-check` (`src/commands/ref-check.ts`, over `src/core/config-refs.ts`) closes
that gap: every code citation in a `.expo-code-review/` setup must be a ref, and every
ref must resolve against the checkout. It is deterministic — no model, no network —
in the same family as `ecr verify-config` (see [LLP 0007][verify]).

Two measurements motivated the strict form. Swept against a real adopting monorepo
(universe) the check found 165 citations, none of them annotated or verified by
anything; swept against this repo's own setup it found 24 [observed]. Not one of those
citations was checked before this existed.

## The `@ref` Grammar

One grammar, reused from the engine's own LLP annotations, so an author learns it once:

    @ref <target> [relation] — why it matters

In markdown it lives in an HTML comment, in JSONC after `//`. Targets:

| Target | Resolves when |
|---|---|
| `path/to/file.ts` | the file exists |
| `path/to/dir/` | the directory exists (trailing slash is required) |
| `path/to/file.ts#symbolName` | the file exists and still contains that whole word |
| `path/to/doc.md#heading` | the file exists and has that heading |
| `glob:**/Handler.kt` | at least one file in the repo matches |
| `https://…` | shape only, never fetched |

Refs are **always repo-root-relative**, including inside a scope's setup dir. A scope's
prompts describe the same tree the reviewer sees in the diff, so a second base
directory would only create ambiguity about which one a ref meant. Scoped prompts do
naturally cite their own subtree (`general-central/module` for
`infrastructure/general-central/module`), so that stays a broken ref — but the message
resolves it against the scope root and names the root-relative form to use.

`glob:` exists for readability. A Kotlin path 90 characters deep gets abbreviated in
prose (`.../config/MetricGroupCounter.kt`) and an abbreviation cannot be resolved, so
the check suggests the suffix glob `glob:**/config/MetricGroupCounter.kt` — short in the
prompt, still verified.

**Invariant:** a target is data, never a command. Resolution reads files inside the repo
root only, via the same `pathInside` confinement the verifier uses ([LLP 0005][verify5]);
absolute paths and `..` escapes are refused, not resolved.

## No Line Numbers, Symbol Anchors Instead

A ref may not pin a line. `src/auth.ts:42` is refused in an annotation *and* in prose,
because a line number is the one form of citation that rots without any signal: insert
a line above it and the ref still "resolves", now pointing at unrelated code. `#symbol`
is the robust alternative — it survives the code moving inside its file, and breaks
exactly when the thing cited is renamed or deleted, which is when a human should look.

For the same reason there is no content hash or pinned revision in the grammar. A digest
would trip on every edit to the cited file, including edits that leave the prompt
perfectly correct, and a check that cries wolf gets disabled. The drift signal lives on
the review side instead (below).

## Unannotated Citations Are Broken Refs

Checking only what an author annotated would make the mechanism decorative: the stale
citations are precisely the ones nobody thought about. So a backticked token in a setup
file that *looks like* a repo path and is not a ref fails the check.

That rule needs a precise notion of "looks like a path", because prompts also backtick
config keys, severities, commands and model ids. It comes in two tiers.

**Shape alone** (`isCodeCitation`): an allowlisted source extension, a trailing slash, or
a wildcard tail inside a path — and never whitespace, `:`, `<`, `(` or quotes. So
`session.ts`, `src/entities/oauth/` and `.github/workflows/**` are citations, while
`ecr ci`, `label:<agent>`, `knex.raw()`, `critical` and a bare `.ts` are prose. The
allowlist carries native build files (`.mm`, `.gradle`, `.xml`, `.plist`, `.podspec`, …),
which mobile prompts cite constantly; `.env` stays off it, because `process.env` is the
commoner token. Fenced code blocks are skipped whole: they are examples, not claims about
the tree.

**Shape plus the filesystem** (`pathishCandidates`), for the citations shape cannot
settle. A reviewer of this feature named the case: a Terraform prompt citing
`eas-build-worker/terraform`, `general-central/{module,production}` and `finops`, with
"this is very likely going to drift" [observed] — not one of those has an extension, and
`anthropic/claude-opus-5` is shaped identically while naming no file. Syntax cannot tell
them apart, so an extensionless token counts as a citation exactly when it *names
something real*: probed against the scope's own subtree first, then the repo root (a
scoped prompt citing `alerts/` means its own tree even when the root has one too), brace
lists cut back to their fixed prefix. A token carrying `*` resolves as a glob instead,
scope-rebased when that is what matches, so the suggested `glob:` ref itself resolves.
Model ids resolve to nothing and stay prose.

A trailing slash is shape, but not enough on its own. Prompts for a repo of many
packages say `ios/`, `src/` or `android/src/` meaning *each package's* directory of that
name, and no single ref can pin that: `ios/` does not exist at the root, and
`glob:**/ios/**` matches the whole tree, so it would verify nothing. So a trailing-slash
token that resolves at neither the scope root nor the repo root is a citation only when
no directory of that name exists anywhere in the repo; if one does, it is
package-relative prose. Swept against expo/expo this removed 28 of 149 problems, every
one of them a package-relative name whose suggested fix could never resolve [observed].
The tradeoff is the extensionless one again: a misspelled `iso/` or a deleted `oldpkg/`
still fails, but a stale `foo/bar/` whose name survives somewhere else
in the tree goes quiet.

Every suggested fix must itself resolve, or following the message trades one failure
for another. A partial path (`start/doctor/apple/XcodePrerequisite.ts`) is taught the
one repo file it is a suffix of, or `glob:**/<token>` when several are, and a suffix glob
covers the partial path it was written for: coverage reads each `**/` as zero or more
directories, as routing does ([LLP 0004][dialect]), while resolution keeps the shared
dialect unchanged, so `./ref-check` needs no change. A wildcard directory
(`packages/*/apple/`) is taught `glob:packages/*/apple/**`, since a glob matches files
only, and a leading `./` is dropped, since repo paths never carry one. A citation that matches nothing at
all gets no suggestion: the message says it does not resolve and may be stale, which is
usually the real finding.

The consequence is deliberate: an extensionless path that had already drifted before
adoption is invisible (nothing distinguishes it from prose), while every one that is true
today gets pinned and will be caught the moment it moves. This mechanism prevents future
drift; it does not retroactively find old drift.

The escape hatch is explicit and per-token: `@ref-ignore knex.raw()` in a comment.
Anything the heuristic misclassifies is one short line away from silence, which is why
the rule can afford to be strict rather than advisory.

**Invariant:** the check never rewrites a prompt. It reports; a human decides whether the
ref or the prompt was wrong. A stale citation often means the *guidance* is stale, not
just the path.

## Structural Refs Need No Annotation

Some refs the config already declares, so they are checked without annotation:
`enforceAgents` ids must exist as `agents/<id>.md` in the ROOT setup (that is where the
loader resolves them, see [LLP 0006][routing]), every scope's `config` must point at a
real `.expo-code-review/` directory inside the repo, and every scope glob must match at
least one file — a scope whose paths match nothing ships prompts that review nothing.

An agent file's `extends` value is one more. It must name another file in the same
`agents/` directory that has no `extends` itself. The check calls the loader's own rule, so
the two cannot disagree [observed: `agentExtendsIssue`]. The loader leaves such a file out
with a setup warning ([LLP 0006][extends]), so an `enforceAgents` id must also name a file
that loads: a file that exists but does not load would stop every routed review after the
merge, and only this check sees it before.

## What Gets Scanned

Setup dirs are found by walking the tree, not by reading `routing.jsonc`: a scope dir the
manifest forgot still ships prompts, and its stale refs are exactly what this exists to
surface — the same reason `ecr verify-config` sweeps on disk instead of trusting the
manifest ([LLP 0007][verify]). Inside a setup dir the scan covers prompts and configs
(`.md`, `.json`, `.jsonc`, `.txt`) and skips dot entries, so `.runs/` artifacts are never
scanned. Dot directories elsewhere are skipped too, which keeps `.claude/worktrees/`
checkouts of the same repo from being swept as if they were scopes. `.expo-agents/` is the
exception: besides its `code-review/` child, the walk enters its other children with the same
skips, so a scope that keeps its config at `.expo-agents/<scope>/.expo-agents/code-review/` is
swept, while `.expo-agents/.claude/` and `.expo-agents/node_modules/` are not
[observed: `discoverSetupDirs`].

## Run Points: Command and Review

`ecr ref-check` exits 1 on any problem: that is the gate, for CI or a pre-commit hook.

The review path also runs it, and never fails a PR's checks with it — that invariant
holds ([LLP 0002][pipeline]). Instead the review *advises*: broken refs in the setup
become a note the reviewer comment carries, and `citedPathsTouchedBy` adds the drift
signal a static check cannot give — "this PR changes code your reviewer prompts cite, so
the guidance may need updating" — even when the ref still resolves. Only refs that fail
to resolve count toward the first note; a line-number citation is refused by the command
but usually names a file that exists, so it is not reported as unresolved. The drift
signal matches by prefix, so a ref to a top-level directory (`packages/`, `docs/`) is
still checked but does not feed it. With every suggested ref followed, plus `packages/`,
`docs/` and `apps/`, the note fired on 282 of expo/expo's last 300 commits; without the
top-level directories, 196 [observed]. A note that fires on nearly every PR is noise.
The cut stops at one segment because two (`packages/expo-ui/`) usually name one unit
someone owns, where a PR touching it is the signal working; the remaining volume comes
mostly from such package directories, and from wide two-segment ones like
`docs/pages/`, which an author should narrow by hand.

In CI the config comes from the trusted base ref while refs resolve against the PR head tree, so a PR that
moves cited code is reported against the config that will actually review it.

## Two Checkers, One Grammar

The engine repo now has two ref checkers, and they scan overlapping files: `./ref-check`
(the LLP corpus validator, which walks the whole tree) and `ecr ref-check` (setup dirs
only). Running both surfaced two genuine conflicts, where one checker failed an
annotation the other accepted [observed]:

- `glob:` targets were unknown to `./ref-check`, which read them as a literal path and
  reported "path not found".
- Documenting the syntax broke both: a usage line containing the comment form with a
  `<target>` placeholder was collected as a real ref, and so were the README's fenced
  examples — the docs that teach refs were the first thing the checkers rejected.

All of it is fixed in the grammar rather than per-checker: `glob:` is understood by both,
a target starting with `<` or a backtick is a documentation placeholder, and an annotation
inside a fenced code block is an example that neither checker resolves.

Ownership stays split by target kind, not by file: an `LLP NNNN` target belongs to the
design corpus and its own checker, so `ecr ref-check` neither resolves nor counts one —
it owns exactly the refs that cite the reviewed repo's code. That split is why the
templates can keep their engine annotations and still scaffold a repo that passes
`ecr ref-check` on day one (asserted in `init-scaffold.test.ts`). An earlier attempt had
`ecr init` strip those annotations while scaffolding; it mixed the two mechanisms and
broke the "workflow templates land byte-identical" invariant [observed]. Parsing is what
must be right: `LLP 0009#anchor` is one target containing a space, and taking the first
whitespace-separated token left a bare `LLP` that read as a broken path.

**Invariant:** the grammar is shared. A change to target kinds, the placeholder rule, or
the glob dialect must land in `./ref-check` and `src/core/config-refs.ts` together, or the
same annotation will pass one checker and fail the other.

[verify]: 0007-cli-commands-and-ci.explainer.md#verify-config-the-config-guard
[dialect]: 0004-diff-noise-and-prompts.explainer.md#the-mini-glob-dialect
[verify5]: 0005-verification-fingerprints-rendering.explainer.md#verifier-confinement-and-fail-open
[routing]: 0006-config-schema-loading-routing.explainer.md#routing-manifest
[extends]: 0006-config-schema-loading-routing.explainer.md#agent-extends
[pipeline]: 0002-review-engine-pipeline.explainer.md#pipeline-stages
