import { test, expect } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  checkConfigRefs,
  citedPathsTouchedBy,
  discoverSetupDirs,
  findProseCitations,
  isCodeCitation,
  parseRefAnnotations,
  parseRefIgnores,
  reviewSetupRefNotes,
  slugifyHeading,
  suggestedRef,
} from "../core/config-refs.js";
import { refCheckCommand } from "../commands/ref-check.js";

const REF = "@ref";

async function makeRepo(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "ecr-refs-test-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  return root;
}

/** A minimal setup dir: agents/ plus whatever the test adds. */
function setup(extra: Record<string, string>): Record<string, string> {
  return {
    ".expo-code-review/config.jsonc": "{}\n",
    ".expo-code-review/agents/security.md": "# Security\n",
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// parsing
// ---------------------------------------------------------------------------

test("parses refs from markdown comments and from // comments, with line numbers", () => {
  const md = `# Title\n\n<!-- ${REF} src/a.ts — the invariant -->\nprose\n<!-- ${REF} src/b.ts#foo [implements] -->\n`;
  expect(parseRefAnnotations(md, "agents/x.md")).toEqual([
    { file: "agents/x.md", line: 3, target: "src/a.ts" },
    { file: "agents/x.md", line: 5, target: "src/b.ts#foo" },
  ]);

  const jsonc = `{\n  // ${REF} src/c.ts — why\n  "a": 1\n}\n`;
  expect(parseRefAnnotations(jsonc, "config.jsonc")).toEqual([
    { file: "config.jsonc", line: 2, target: "src/c.ts" },
  ]);
});

test("@ref-ignore lists tokens that are prose, not citations", () => {
  const text = `<!-- ${REF}-ignore knex.raw() session.ts -->\n`;
  expect([...parseRefIgnores(text)].sort()).toEqual(["knex.raw()", "session.ts"]);
  // the ignore marker must not be collected as a ref itself
  expect(parseRefAnnotations(text, "a.md")).toEqual([]);
});

test("isCodeCitation separates paths from prose tokens", () => {
  for (const token of [
    "server/www/src/utils/session.ts",
    "session.ts",
    "src/entities/oauth/",
    ".github/workflows/**",
    "*PrivacyPolicy.ts",
    "castai-spot.tf",
    "*/.terraform.lock.hcl",
  ]) {
    expect(isCodeCitation(token)).toBe(true);
  }
  for (const token of [
    "ecr ci",
    "label:<agent>",
    "knex.raw()",
    "openai/gpt-5.5",
    "**",
    "/",
    "critical",
    '{ "findings": [] }',
  ]) {
    expect(isCodeCitation(token)).toBe(false);
  }
});

test("prose citations skip fenced code blocks", () => {
  const text = "`a/b.ts` here\n\n```\n`c/d.ts` example\n```\n\n`e/f.ts` again\n";
  expect(findProseCitations(text).map((c) => c.token)).toEqual(["a/b.ts", "e/f.ts"]);
});

test("suggestedRef turns abbreviated and bare citations into suffix globs", () => {
  expect(suggestedRef("server/www/src/a.ts")).toBe("server/www/src/a.ts");
  expect(suggestedRef(".../config/MetricGroupCounter.kt")).toBe(
    "glob:**/config/MetricGroupCounter.kt",
  );
  expect(suggestedRef("session.ts")).toBe("glob:**/session.ts");
  expect(suggestedRef("*PrivacyPolicy.ts")).toBe("glob:**/*PrivacyPolicy.ts");
});

test("slugifyHeading matches GitHub anchors", () => {
  expect(slugifyHeading("The `@ref` Grammar")).toBe("the-ref-grammar");
  expect(slugifyHeading("No Line Numbers, Symbol Anchors")).toBe("no-line-numbers-symbol-anchors");
});

// ---------------------------------------------------------------------------
// resolution
// ---------------------------------------------------------------------------

test("a ref to an existing file, dir, symbol, heading, and glob resolves", async () => {
  const root = await makeRepo(
    setup({
      "src/auth.ts": "export function verifySession() {}\n",
      "src/entities/oauth/index.ts": "export const x = 1;\n",
      "docs/DESIGN.md": "# Design\n\n## Session Rules\n\ntext\n",
      ".expo-code-review/agents/security.md":
        `<!-- ${REF} src/auth.ts — the only session entry point -->\n` +
        `<!-- ${REF} src/auth.ts#verifySession -->\n` +
        `<!-- ${REF} src/entities/oauth/ -->\n` +
        `<!-- ${REF} docs/DESIGN.md#session-rules -->\n` +
        `<!-- ${REF} glob:src/**/*.ts -->\n`,
    }),
  );
  const report = await checkConfigRefs({ root });
  expect(report.problems).toEqual([]);
  expect(report.ok).toBe(true);
  expect(report.refs).toHaveLength(5);
  expect(report.citedPaths).toContain("src/auth.ts");
});

test("a ref to a moved file, a renamed symbol, or a missing heading is broken", async () => {
  const root = await makeRepo(
    setup({
      "src/auth.ts": "export function verifySession() {}\n",
      "docs/DESIGN.md": "# Design\n",
      ".expo-code-review/agents/security.md":
        `<!-- ${REF} src/moved.ts — gone -->\n` +
        `<!-- ${REF} src/auth.ts#checkSession -->\n` +
        `<!-- ${REF} docs/DESIGN.md#session-rules -->\n`,
    }),
  );
  const report = await checkConfigRefs({ root });
  expect(report.ok).toBe(false);
  expect(report.problems.map((p) => [p.line, p.kind])).toEqual([
    [1, "broken-ref"],
    [2, "broken-ref"],
    [3, "broken-ref"],
  ]);
  expect(report.problems[0]!.problem).toContain("no such path");
  expect(report.problems[1]!.problem).toContain("no longer contains");
  expect(report.problems[2]!.problem).toContain("no heading");
});

test("line-number refs and citations are refused, in an annotation or in prose", async () => {
  const root = await makeRepo(
    setup({
      "src/auth.ts": "export function verifySession() {}\n",
      ".expo-code-review/agents/security.md": `<!-- ${REF} src/auth.ts:42 — the check -->\n\nSee \`src/auth.ts:42-51\`.\n`,
    }),
  );
  const report = await checkConfigRefs({ root });
  expect(report.problems.every((p) => p.kind === "line-number-ref")).toBe(true);
  expect(report.problems).toHaveLength(2);
});

test("a ref may never escape the repository", async () => {
  const root = await makeRepo(
    setup({
      ".expo-code-review/agents/security.md": `<!-- ${REF} ../outside/secrets.ts -->\n<!-- ${REF} /etc/passwd -->\n`,
    }),
  );
  const report = await checkConfigRefs({ root });
  expect(report.problems).toHaveLength(2);
  expect(report.problems[0]!.problem).toContain("escapes the repository");
  expect(report.problems[1]!.problem).toContain("absolute path");
});

test("an unannotated path citation fails, and @ref-ignore or an annotation clears it", async () => {
  const root = await makeRepo(
    setup({
      "src/auth.ts": "export const a = 1;\n",
      ".expo-code-review/agents/security.md":
        "Read `src/auth.ts` and `knex.raw()` before flagging.\n",
    }),
  );
  const before = await checkConfigRefs({ root });
  expect(before.problems).toHaveLength(1);
  expect(before.problems[0]!.kind).toBe("unannotated-citation");
  expect(before.problems[0]!.problem).toContain(`${REF} src/auth.ts`);

  const fixed = await makeRepo(
    setup({
      "src/auth.ts": "export const a = 1;\n",
      ".expo-code-review/agents/security.md":
        `<!-- ${REF} src/auth.ts — session entry point -->\n` +
        `<!-- ${REF}-ignore knex.raw() -->\n` +
        "Read `src/auth.ts` and `knex.raw()` before flagging.\n",
    }),
  );
  expect((await checkConfigRefs({ root: fixed })).problems).toEqual([]);
});

test("extensionless citations count only when they name something real", async () => {
  const root = await makeRepo({
    "infrastructure/eas-build-worker/terraform/main.tf": "resource {}\n",
    "infrastructure/general-central/module/main.tf": "resource {}\n",
    "infrastructure/finops/main.tf": "resource {}\n",
    "infrastructure/.expo-code-review/config.jsonc": "{}\n",
    "infrastructure/.expo-code-review/agents/terraform-safety.md":
      "State reviewer for `general-central/{module,production}`, `finops`,\n" +
      "`eas-build-worker/terraform`, on `anthropic/claude-opus-5`.\n",
  });
  const report = await checkConfigRefs({ root });
  const tokens = report.problems.map((problem) => problem.problem);
  expect(tokens).toHaveLength(3);
  // the model id is shaped like a path and must never be flagged
  expect(tokens.some((problem) => problem.includes("claude-opus-5"))).toBe(false);
  // a scope-relative citation is taught its root-relative ref
  expect(
    tokens.some((problem) =>
      problem.includes(`${REF} infrastructure/eas-build-worker/terraform/ —`),
    ),
  ).toBe(true);
  expect(tokens.some((problem) => problem.includes(`${REF} infrastructure/finops/ —`))).toBe(true);
});

test("the ref the message suggests silences the citation it was suggested for", async () => {
  // A scoped prompt names an app by its directory basename; the ref that pins it is
  // the root-relative path. Coverage has to connect the two, or the suggested fix is
  // not a fix. Both the plain and the glob form of that path must count.
  const files = (pin: string): Record<string, string> => ({
    "infrastructure/cert-manager/kustomization.yaml": "resources: []\n",
    "infrastructure/.expo-code-review/config.jsonc": "{}\n",
    "infrastructure/.expo-code-review/agents/k8s.md": `${pin}\n\nApps: \`cert-manager\`.\n`,
  });

  const unpinned = await checkConfigRefs({ root: await makeRepo(files("")) });
  expect(unpinned.problems).toHaveLength(1);
  expect(unpinned.problems[0]!.problem).toContain(`${REF} infrastructure/cert-manager/ —`);

  for (const pin of [
    `<!-- ${REF} infrastructure/cert-manager/ — the app -->`,
    `<!-- ${REF} glob:infrastructure/cert-manager/** — the app -->`,
  ]) {
    expect((await checkConfigRefs({ root: await makeRepo(files(pin)) })).problems).toEqual([]);
  }
});

test("a scope-relative citation WITH an extension is covered by its precise ref", async () => {
  const files = (pin: string): Record<string, string> => ({
    "infrastructure/pgbouncer/base/pdb.yaml": "kind: PodDisruptionBudget\n",
    "server/www/k8s/pdb.yaml": "kind: PodDisruptionBudget\n",
    "infrastructure/.expo-code-review/config.jsonc": "{}\n",
    "infrastructure/.expo-code-review/agents/k8s.md": `${pin}\n\nSee \`pgbouncer/base/pdb.yaml\`.\n`,
  });

  const unpinned = await checkConfigRefs({ root: await makeRepo(files("")) });
  expect(unpinned.problems).toHaveLength(1);
  // the suggestion is the precise path, never a basename glob
  expect(unpinned.problems[0]!.problem).toContain(
    `${REF} infrastructure/pgbouncer/base/pdb.yaml —`,
  );

  const pinned = await checkConfigRefs({
    root: await makeRepo(
      files(`<!-- ${REF} infrastructure/pgbouncer/base/pdb.yaml — the PDB this rule is about -->`),
    ),
  });
  expect(pinned.problems).toEqual([]);
});

test("a scope-relative wildcard token gets a glob suggestion that itself resolves", async () => {
  const files = (pin: string): Record<string, string> => ({
    "infra/pgbouncer/production/patch.yaml": "x\n",
    "infra/.expo-code-review/config.jsonc": "{}\n",
    "infra/.expo-code-review/agents/a.md": `${pin}\nSee \`pgbouncer/*/patch.yaml\`.\n`,
  });
  const report = await checkConfigRefs({ root: await makeRepo(files("")) });
  expect(report.problems).toHaveLength(1);
  expect(report.problems[0]!.problem).toContain(`${REF} glob:infra/pgbouncer/*/patch.yaml`);
  // …and that suggestion, once written, clears the citation and resolves
  const pinned = await checkConfigRefs({
    root: await makeRepo(files(`<!-- ${REF} glob:infra/pgbouncer/*/patch.yaml — the patches -->`)),
  });
  expect(pinned.problems).toEqual([]);
});

test("scope wins over root when both could satisfy an extensionless citation", async () => {
  const root = await makeRepo({
    "alerts/root.txt": "x\n",
    "infra/alerts/scope.tf": "y\n",
    "infra/.expo-code-review/config.jsonc": "{}\n",
    "infra/.expo-code-review/agents/a.md": "Watch `alerts/` closely.\n",
  });
  const report = await checkConfigRefs({ root });
  expect(report.problems).toHaveLength(1);
  expect(report.problems[0]!.problem).toContain(`${REF} infra/alerts/ —`);
});

test("a token carrying its own wildcard keeps the glob suggestion", async () => {
  const root = await makeRepo({
    ".github/workflows/deploy.yml": "on: push\n",
    ".expo-code-review/config.jsonc": "{}\n",
    ".expo-code-review/agents/sec.md": "Changes under `.github/workflows/**` are high risk.\n",
  });
  const report = await checkConfigRefs({ root });
  expect(report.problems[0]!.problem).toContain(`${REF} glob:.github/workflows/**`);
});

test("a scope-relative annotated ref is broken, and names the root-relative fix", async () => {
  const root = await makeRepo({
    "infrastructure/general-central/module/main.tf": "resource {}\n",
    "infrastructure/.expo-code-review/config.jsonc": "{}\n",
    "infrastructure/.expo-code-review/agents/terraform-safety.md": `<!-- ${REF} general-central/module/ — the module tree -->\n`,
  });
  const report = await checkConfigRefs({ root });
  expect(report.problems).toHaveLength(1);
  expect(report.problems[0]!.kind).toBe("broken-ref");
  expect(report.problems[0]!.problem).toContain(
    "did you mean infrastructure/general-central/module",
  );
});

// ---------------------------------------------------------------------------
// structural refs
// ---------------------------------------------------------------------------

test("routing: a scope with no setup dir, an unknown enforced agent, and a dead glob all fail", async () => {
  const root = await makeRepo(
    setup({
      "src/a.ts": "export const a = 1;\n",
      ".expo-code-review/routing.jsonc": JSON.stringify({
        defaults: { enforceAgents: ["security", "ghost"] },
        scopes: [
          { name: "default", paths: ["**/*"], config: "." },
          { name: "billing", paths: ["nope/**"], config: "packages/billing" },
        ],
      }),
    }),
  );
  const report = await checkConfigRefs({ root });
  const problems = report.problems.filter((p) => p.kind === "structural").map((p) => p.problem);
  expect(problems).toHaveLength(3);
  expect(problems.some((p) => p.includes('scope "billing" has no packages/billing/'))).toBe(true);
  expect(problems.some((p) => p.includes("agents/ghost.md"))).toBe(true);
  expect(problems.some((p) => p.includes("matches no file in the repo: nope/**"))).toBe(true);
});

test("enforceAgents is judged against the manifest's own setup dir, not the code tree", async () => {
  // The `ecr ci` shape: setup from a trusted base-ref checkout, code from the PR head.
  const code = await makeRepo({ "src/a.ts": "export const a = 1;\n" });
  const trustedBase = await makeRepo({
    ".expo-code-review/agents/security.md": "# Security\n",
    ".expo-code-review/routing.jsonc": JSON.stringify({
      defaults: { enforceAgents: ["security"] },
      scopes: [{ name: "default", paths: ["**/*"], config: "." }],
    }),
  });
  const report = await checkConfigRefs({
    root: code,
    setupDirs: [path.join(trustedBase, ".expo-code-review")],
  });
  expect(report.problems.filter((problem) => problem.problem.includes("enforceAgents"))).toEqual(
    [],
  );
});

test("agent `extends`: a value that names no usable file fails, with the file and line", async () => {
  const root = await makeRepo(
    setup({
      ".expo-code-review/agents/security-grok.md":
        "---\nextends: security\nmodel: xai/grok-5\n---\n",
      ".expo-code-review/agents/typo.md": "---\nmodel: xai/grok-5\nextends: securty\n---\n",
      ".expo-code-review/agents/chain.md": "---\nextends: security-grok\n---\n",
      ".expo-code-review/agents/self.md": "---\nextends: self\n---\n",
      ".expo-code-review/agents/empty.md": "---\nextends:\n---\n",
    }),
  );
  const report = await checkConfigRefs({ root });
  const problems = report.problems.map((p) => `${p.file}:${p.line} ${p.kind} ${p.problem}`);
  expect(problems).toHaveLength(4);
  const agents = path.join(".expo-code-review", "agents");
  expect(problems[0]).toContain(`${path.join(agents, "chain.md")}:2 structural`);
  expect(problems[0]).toContain('names "security-grok", which has `extends` itself');
  expect(problems[1]).toContain(`${path.join(agents, "empty.md")}:2 structural`);
  expect(problems[2]).toContain(`${path.join(agents, "self.md")}:2 structural`);
  expect(problems[3]).toContain(`${path.join(agents, "typo.md")}:3 structural`);
  expect(problems[3]).toContain(
    'names "securty", which is no other file in this agents/ directory',
  );
  for (const problem of problems) {
    expect(problem).toContain("so this agent does not load");
  }
});

test("agent `extends`: a scope's file is judged against that scope's agents/ directory", async () => {
  const root = await makeRepo(
    setup({
      // `security` is a root agent, and the scope has no file with that id.
      "packages/billing/.expo-code-review/config.jsonc": "{}\n",
      "packages/billing/.expo-code-review/agents/billing.md": "# Billing\n",
      "packages/billing/.expo-code-review/agents/security-grok.md": "---\nextends: security\n---\n",
      "packages/billing/.expo-code-review/agents/billing-grok.md": "---\nextends: billing\n---\n",
    }),
  );
  const report = await checkConfigRefs({ root });
  expect(report.problems.map((p) => p.file)).toEqual([
    path.join("packages", "billing", ".expo-code-review", "agents", "security-grok.md"),
  ]);
});

test("routing: an enforced agent whose `extends` names no usable file fails", async () => {
  const root = await makeRepo(
    setup({
      "src/a.ts": "export const a = 1;\n",
      ".expo-code-review/agents/security-grok.md": "---\nextends: security\n---\n",
      ".expo-code-review/agents/security-fast.md": "---\nextends: securty\n---\n",
      ".expo-code-review/routing.jsonc": JSON.stringify({
        defaults: { enforceAgents: ["security-grok", "security-fast"] },
        scopes: [{ name: "default", paths: ["**/*"], config: "." }],
      }),
    }),
  );
  const report = await checkConfigRefs({ root });
  // The file exists, but the loader leaves it out, and `ecr ci` then skips the routed run.
  const enforced = report.problems.filter((p) => p.problem.includes("enforceAgents"));
  expect(enforced.map((p) => p.problem)).toEqual([
    'enforceAgents names "security-fast", but agents/security-fast.md does not load because of its `extends`',
  ]);
});

test("scope setup dirs are swept too, and dot dirs (other worktrees) are not", async () => {
  const root = await makeRepo(
    setup({
      "packages/billing/.expo-code-review/agents/money.md": `<!-- ${REF} src/gone.ts -->\n`,
      ".claude/worktrees/other/.expo-code-review/agents/x.md": `<!-- ${REF} src/gone.ts -->\n`,
    }),
  );
  const dirs = await discoverSetupDirs(root);
  expect(dirs.map((d) => path.relative(root, d)).sort()).toEqual([
    ".expo-code-review",
    path.join("packages", "billing", ".expo-code-review"),
  ]);
  const report = await checkConfigRefs({ root });
  expect(report.problems).toHaveLength(1);
  expect(report.problems[0]!.file).toBe(
    path.join("packages", "billing", ".expo-code-review", "agents", "money.md"),
  );
});

test("a setup dir nested inside .expo-agents, such as a routed scope config, is swept", async () => {
  const root = await makeRepo({
    ".expo-agents/code-review/agents/security.md": "# Security\n",
    ".expo-agents/autonomous-code-review/.expo-agents/code-review/agents/deep.md": `<!-- ${REF} src/gone.ts -->\n`,
    // Dot dirs and node_modules under .expo-agents stay skipped, as at the root.
    ".expo-agents/.claude/worktrees/other/.expo-agents/code-review/agents/x.md": `<!-- ${REF} src/gone.ts -->\n`,
    ".expo-agents/node_modules/pkg/.expo-code-review/agents/y.md": `<!-- ${REF} src/gone.ts -->\n`,
  });
  const dirs = await discoverSetupDirs(root);
  expect(dirs.map((d) => path.relative(root, d)).sort()).toEqual([
    path.join(".expo-agents", "autonomous-code-review", ".expo-agents", "code-review"),
    path.join(".expo-agents", "code-review"),
  ]);
  const report = await checkConfigRefs({ root });
  expect(report.problems.map((problem) => problem.file)).toEqual([
    path.join(
      ".expo-agents",
      "autonomous-code-review",
      ".expo-agents",
      "code-review",
      "agents",
      "deep.md",
    ),
  ]);
});

test("one ref covers the prose form of the same citation", async () => {
  const root = await makeRepo(
    setup({
      "src/commands/review.ts": "export const a = 1;\n",
      "src/core/util.ts": "export function errorMessage() {}\n",
      "docs/deep/nested/Handler.kt": "class Handler\n",
      ".expo-code-review/agents/security.md":
        `<!-- ${REF} glob:src/commands/*.ts — the command shape -->\n` +
        `<!-- ${REF} src/core/util.ts#errorMessage — the error path -->\n` +
        `<!-- ${REF} glob:**/Handler.kt — the handlers -->\n` +
        "Commands in `src/commands/*.ts` report via `src/core/util.ts`, like `.../nested/Handler.kt`.\n",
    }),
  );
  expect((await checkConfigRefs({ root })).problems).toEqual([]);
});

test("annotations inside a fenced block document the grammar and are not resolved", () => {
  const text = `<!-- ${REF} src/real.ts -->\n\n\`\`\`md\n<!-- ${REF} src/example.ts — how to write one -->\n\`\`\`\n`;
  expect(parseRefAnnotations(text, "agents/x.md").map((ref) => ref.target)).toEqual([
    "src/real.ts",
  ]);
});

test("an LLP target belongs to another mechanism: not resolved, not counted", async () => {
  const root = await makeRepo(
    setup({
      ".expo-code-review/agents/security.md":
        `<!-- ${REF} LLP 0009#config-and-prompt-templates [implements] — engine corpus -->\n` +
        `<!-- ${REF} LLP 4 -->\n`,
    }),
  );
  const report = await checkConfigRefs({ root });
  expect(report.problems).toEqual([]);
  expect(report.refs).toEqual([]);
  expect(report.citedPaths).toEqual([]);
});

test("a target starting with < is a documented placeholder, not a citation", async () => {
  const root = await makeRepo(
    setup({
      ".expo-code-review/agents/security.md": `<!-- ${REF} <path/to/file.ts>#<symbol> — example -->\n`,
    }),
  );
  expect((await checkConfigRefs({ root })).problems).toEqual([]);
});

// ---------------------------------------------------------------------------
// review-side signal
// ---------------------------------------------------------------------------

test("reviewSetupRefNotes advises on broken refs and on cited code the PR changes", async () => {
  const root = await makeRepo(
    setup({
      "src/auth.ts": "export const a = 1;\n",
      ".expo-code-review/agents/security.md": `<!-- ${REF} src/auth.ts — entry point -->\n<!-- ${REF} src/gone.ts — moved -->\n`,
    }),
  );
  const setupDir = path.join(root, ".expo-code-review");
  const notes = await reviewSetupRefNotes({
    root,
    setupDirs: [setupDir],
    changedFiles: ["src/auth.ts"],
  });
  expect(notes).toHaveLength(2);
  expect(notes[0]).toContain("no longer resolves");
  expect(notes[0]).toContain("ecr ref-check");
  expect(notes[1]).toContain("src/auth.ts");

  // An unannotated citation is a command-level failure, not review advice.
  const prose = await makeRepo(
    setup({
      "src/auth.ts": "export const a = 1;\n",
      ".expo-code-review/agents/security.md": "Read `src/auth.ts`.\n",
    }),
  );
  expect(
    await reviewSetupRefNotes({
      root: prose,
      setupDirs: [path.join(prose, ".expo-code-review")],
      changedFiles: [],
    }),
  ).toEqual([]);
});

test("a ref to scrubbed ambient config is not review advice (the read root removes it)", async () => {
  const root = await makeRepo(
    setup({
      "src/auth.ts": "export const a = 1;\n",
      ".expo-code-review/shared.md":
        `<!-- ${REF} AGENTS.md — the conventions to judge against -->\n` +
        `<!-- ${REF} CLAUDE.md#conventions — same, with an anchor -->\n` +
        `<!-- ${REF} glob:**/.env.local — same, as a glob -->\n` +
        `<!-- ${REF} src/gone.ts — really moved -->\n`,
    }),
  );
  const setupDir = path.join(root, ".expo-code-review");
  const notes = await reviewSetupRefNotes({ root, setupDirs: [setupDir], changedFiles: [] });
  expect(notes).toHaveLength(1);
  expect(notes[0]).toContain("1 ref(s)");
  expect(notes[0]).not.toContain("shared.md:1");

  // The standalone gate still reports all of them — there the tree is a real checkout.
  expect((await checkConfigRefs({ root })).problems).toHaveLength(4);
});

test("setup problems are labelled by setup-dir position when the config lives outside the tree", async () => {
  const code = await makeRepo({ "src/auth.ts": "export const a = 1;\n" });
  const trustedBase = await makeRepo(
    setup({ ".expo-code-review/agents/security.md": `<!-- ${REF} src/gone.ts -->\n` }),
  );
  const report = await checkConfigRefs({
    root: code,
    setupDirs: [path.join(trustedBase, ".expo-code-review")],
  });
  expect(report.problems).toHaveLength(1);
  expect(report.problems[0]!.file).toBe(
    path.join(".expo-agents", "code-review", "agents", "security.md"),
  );
});

test("citedPathsTouchedBy reports cited paths a PR changed, dirs included", async () => {
  const root = await makeRepo(
    setup({
      "src/auth.ts": "export const a = 1;\n",
      "src/entities/oauth/index.ts": "export const b = 2;\n",
      ".expo-code-review/agents/security.md": `<!-- ${REF} src/auth.ts — entry point -->\n<!-- ${REF} src/entities/oauth/ -->\n`,
    }),
  );
  const report = await checkConfigRefs({ root });
  expect(citedPathsTouchedBy(report, ["src/auth.ts", "README.md"])).toEqual(["src/auth.ts"]);
  expect(citedPathsTouchedBy(report, ["src/entities/oauth/token.ts"])).toEqual([
    "src/entities/oauth",
  ]);
  expect(citedPathsTouchedBy(report, ["README.md"])).toEqual([]);
});

// ---------------------------------------------------------------------------
// the command's argument parsing
// ---------------------------------------------------------------------------

test("--root refuses a flag-shaped value instead of checking a nonexistent tree", async () => {
  await refCheckCommand(["--root", "--json"]);
  expect(process.exitCode).toBe(2);
  process.exitCode = 0;

  await refCheckCommand(["--root"]);
  expect(process.exitCode).toBe(2);
  process.exitCode = 0;
});

test("routing: a glob counts as live under the same matcher scope assignment uses", async () => {
  // Matches only when each `**/` can match zero directories on its own.
  const root = await makeRepo(
    setup({
      "ios/src/A.swift": "struct A {}\n",
      ".expo-code-review/routing.jsonc": JSON.stringify({
        scopes: [
          { name: "default", paths: ["**/*"], config: "." },
          { name: "ios", paths: ["**/ios/**/*.swift"], config: "." },
        ],
      }),
    }),
  );
  const report = await checkConfigRefs({ root });
  expect(report.problems.filter((p) => p.problem.includes("matches no file"))).toEqual([]);
});

// ---------------------------------------------------------------------------
// precision: native files, suggestions that resolve, package-relative dirs
// ---------------------------------------------------------------------------

test("native build files are citations by shape; process.env is not", () => {
  for (const token of [
    "RCTFontUtils.mm",
    "ios/EXFoo.m",
    "android/build.gradle",
    "build.gradle.kts",
    "android/src/main/AndroidManifest.xml",
    "Info.plist",
    "ExpoModulesCore.podspec",
    "ios/App.xcodeproj/project.pbxproj",
    "Debug.xcconfig",
    "App.entitlements",
    "gradle.properties",
    "toolchain.cmake",
    "proguard-rules.pro",
    "docs/pages/index.mdx",
  ]) {
    expect(isCodeCitation(token)).toBe(true);
  }
  expect(isCodeCitation("process.env")).toBe(false);
});

test("a suffix glob ref covers the partial path it was written for", async () => {
  const root = await makeRepo(
    setup({
      "packages/cli/src/start/doctor/XcodePrerequisite.ts": "export {}\n",
      ".expo-code-review/agents/security.md":
        `<!-- ${REF} glob:**/start/doctor/XcodePrerequisite.ts — the doctor check -->\n` +
        "See `start/doctor/XcodePrerequisite.ts`.\n",
    }),
  );
  expect((await checkConfigRefs({ root })).problems).toEqual([]);

  // Once the file is gone, the glob ref is the one problem: the prose it covers is not
  // reported a second time (no resolved file stands in for the token here).
  const gone = await makeRepo(
    setup({
      "packages/cli/src/index.ts": "export {}\n",
      ".expo-code-review/agents/security.md":
        `<!-- ${REF} glob:**/start/doctor/XcodePrerequisite.ts — the doctor check -->\n` +
        "See `start/doctor/XcodePrerequisite.ts`.\n",
    }),
  );
  expect((await checkConfigRefs({ root: gone })).problems.map((problem) => problem.kind)).toEqual([
    "broken-ref",
  ]);
});

test("a partial path is taught the one file it names, or a suffix glob when several", async () => {
  const files = (pin: string, extra: Record<string, string> = {}): Record<string, string> =>
    setup({
      "packages/cli/src/export/embed/exportServer.ts": "export {}\n",
      ...extra,
      ".expo-code-review/agents/security.md": `${pin}\nSee \`export/embed/exportServer.ts\`.\n`,
    });

  const unique = await checkConfigRefs({ root: await makeRepo(files("")) });
  expect(unique.problems).toHaveLength(1);
  expect(unique.problems[0]!.problem).toContain(
    `add \`${REF} packages/cli/src/export/embed/exportServer.ts —`,
  );
  const uniquePinned = await checkConfigRefs({
    root: await makeRepo(
      files(`<!-- ${REF} packages/cli/src/export/embed/exportServer.ts — the server -->`),
    ),
  });
  expect(uniquePinned.problems).toEqual([]);

  const twin = { "packages/other/export/embed/exportServer.ts": "export {}\n" };
  const several = await checkConfigRefs({ root: await makeRepo(files("", twin)) });
  expect(several.problems[0]!.problem).toContain(
    `add \`${REF} glob:**/export/embed/exportServer.ts —`,
  );
  const severalPinned = await checkConfigRefs({
    root: await makeRepo(
      files(`<!-- ${REF} glob:**/export/embed/exportServer.ts — both servers -->`, twin),
    ),
  });
  expect(severalPinned.problems).toEqual([]);
});

test("a wildcard directory or ./ glob is taught a glob that matches files", async () => {
  const files = (pin: string): Record<string, string> =>
    setup({
      "packages/a/apple/A.swift": "struct A {}\n",
      "internal/x.ts": "export {}\n",
      ".expo-code-review/agents/ios.md": `${pin}\nSee \`packages/*/apple/\` and \`./internal/*\`.\n`,
    });
  const report = await checkConfigRefs({ root: await makeRepo(files("")) });
  expect(report.problems.map((problem) => problem.problem)).toEqual([
    expect.stringContaining(`add \`${REF} glob:internal/* —`),
    expect.stringContaining(`add \`${REF} glob:packages/*/apple/** —`),
  ]);
  const pinned = await checkConfigRefs({
    root: await makeRepo(
      files(
        `<!-- ${REF} glob:packages/*/apple/** — the apple dirs -->\n` +
          `<!-- ${REF} glob:internal/* — the internals -->`,
      ),
    ),
  });
  expect(pinned.problems).toEqual([]);
});

test("a citation that matches nothing says so instead of suggesting a broken ref", async () => {
  const root = await makeRepo(
    setup({
      "src/a.ts": "export {}\n",
      ".expo-code-review/agents/api.md":
        "See `tools/src/publish-packages/helpers.ts`, `gone.ts` and `tools/gone.ts:12`.\n",
    }),
  );
  const problems = (await checkConfigRefs({ root })).problems.map((problem) => problem.problem);
  expect(problems).toHaveLength(3);
  for (const problem of problems) {
    expect(problem).toContain("matches nothing in the repo");
    expect(problem).not.toContain(`add \`${REF}`);
    expect(problem).not.toContain(`as \`${REF}`);
  }
});

test("a trailing-slash name that exists somewhere is package-relative prose; one that exists nowhere fails", async () => {
  const root = await makeRepo(
    setup({
      "packages/a/ios/A.swift": "struct A {}\n",
      "packages/b/android/src/B.kt": "class B\n",
      ".expo-code-review/agents/native.md":
        "Each package's `ios/` and `android/src/` dirs; never `iso/`.\n",
    }),
  );
  const problems = (await checkConfigRefs({ root })).problems;
  expect(problems.map((problem) => problem.target)).toEqual(["iso/"]);
  expect(problems[0]!.problem).toContain("matches nothing in the repo");
  expect(problems[0]!.problem).not.toContain("glob:");
});

test("a top-level directory ref must resolve but does not feed the drift note", async () => {
  const root = await makeRepo(
    setup({
      "package.json": "{}\n",
      "packages/a/index.ts": "export {}\n",
      ".expo-code-review/agents/security.md":
        `<!-- ${REF} packages/ — every package -->\n` +
        `<!-- ${REF} packages/a/ — one package -->\n` +
        `<!-- ${REF} package.json — the root manifest -->\n` +
        `<!-- ${REF} gone/ — not there -->\n`,
    }),
  );
  const report = await checkConfigRefs({ root });
  expect(report.problems.map((problem) => problem.target)).toEqual(["gone/"]);
  expect(report.citedPaths).toEqual(["package.json", "packages/a"]);
  expect(citedPathsTouchedBy(report, ["packages/b/index.ts"])).toEqual([]);
});

test("a line-number citation of a file that exists is not called unresolvable in the review", async () => {
  const root = await makeRepo(
    setup({
      "src/a.ts": "export {}\n",
      ".expo-code-review/agents/security.md": `<!-- ${REF} src/a.ts:3 — pinned -->\nSee \`src/a.ts:42\`.\n`,
    }),
  );
  const setupDirs = [path.join(root, ".expo-code-review")];
  expect(await reviewSetupRefNotes({ root, setupDirs, changedFiles: [] })).toEqual([]);
  // The command still refuses both.
  expect((await checkConfigRefs({ root })).problems.map((problem) => problem.kind)).toEqual([
    "line-number-ref",
    "line-number-ref",
  ]);
});
