import { describe, expect, it, test } from "bun:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

import {
  isTransientApiError,
  AgentTimeoutError,
  progressFingerprint,
  stallWindowMs,
  stallAction,
  findUnknownModels,
  formatUnknownModels,
  buildOpencodeConfig,
  promptAndParse,
  resolveEngineDispatch,
  resolveOpencodeCli,
  serverStopped,
  STACK_VERIFIER_AGENT,
  META_MODEL_API_BASE_URL,
  opencodeEffortStyle,
  OPENCODE_BUILTIN_AGENTS,
  VERIFIER_AGENT,
  CROSS_CUTTING_AGENT,
} from "../core/opencode.js";
import type { OpencodeHandle } from "../core/opencode.js";
import type { ClaudeCodeHandle } from "../core/claude-code.js";
import type { LoadedConfig } from "../config/schema.js";
import { createSessionCapture } from "../core/session-archive.js";
import { RateLimitWatch } from "../core/throttle.js";

test("resolveEngineDispatch: per-agent router picks the right engine and claude handle", () => {
  const claudeSentinel = { engine: "claude-code" } as ClaudeCodeHandle;
  // Carrier is the opencode handle of a MIXED run: engineOf routes per agent, and a
  // claude-routed agent resolves to the carrier's `.claude` handle.
  const carrier = {
    engine: undefined,
    engineOf: (a: string) => (a === "x" ? "claude-code" : "opencode"),
    claude: claudeSentinel,
  } as unknown as OpencodeHandle;
  expect(resolveEngineDispatch(carrier, "x")).toEqual({
    engine: "claude-code",
    claudeHandle: claudeSentinel,
  });
  expect(resolveEngineDispatch(carrier, "y")).toEqual({ engine: "opencode" });

  // Claude-ONLY run: the carrier IS the claude handle, so a claude-routed agent
  // resolves to the carrier itself, not a `.claude` field.
  const claudeCarrier = {
    engine: "claude-code",
    engineOf: () => "claude-code" as const,
  } as unknown as OpencodeHandle;
  expect(resolveEngineDispatch(claudeCarrier, "any")).toEqual({
    engine: "claude-code",
    claudeHandle: claudeCarrier,
  });

  // No router, no engine → the opencode default.
  const plain = {} as OpencodeHandle;
  expect(resolveEngineDispatch(plain, "any")).toEqual({ engine: "opencode" });
});

/** Minimal LoadedConfig for buildOpencodeConfig tests. */
function configWith(overrides: {
  agents?: Array<{ id: string; model: string; effort?: string }>;
  coordinatorModel?: string;
  auth?: unknown[];
}): LoadedConfig {
  return {
    agents: (overrides.agents ?? [{ id: "correctness", model: "openai/gpt-5.5" }]).map((agent) => ({
      ...agent,
      description: `${agent.id} reviewer`,
      alwaysRun: false,
      temperature: 0.1,
      tools: {},
      promptText: "",
    })),
    coordinator: {
      model: overrides.coordinatorModel ?? "openai/gpt-5.5",
      temperature: 0,
      promptText: "",
    },
    auth: overrides.auth ?? [{ mode: "api-key", provider: "openai" }],
    research: { enabled: true, maxQueries: 8, resultsPerQuery: 2, timeoutMs: 15_000 },
  } as unknown as LoadedConfig;
}

test("classifies rate-limit / 5xx / network errors as transient", () => {
  for (const message of [
    "HTTP 429 Too Many Requests",
    "rate limit exceeded",
    "Overloaded",
    "status 503 Service Unavailable",
    "server error 500",
    "fetch failed",
    "read ECONNRESET",
    "connect ETIMEDOUT 1.2.3.4:443",
    "getaddrinfo ENOTFOUND api.anthropic.com",
    "socket hang up",
  ]) {
    expect(isTransientApiError(new Error(message))).toBe(true);
  }
});

test("does not treat deterministic failures as transient", () => {
  for (const message of [
    'Agent "correctness" did not return parseable JSON after retries',
    "HTTP 400 Bad Request",
    "HTTP 401 Unauthorized",
    "HTTP 403 Forbidden",
    "invalid model id",
  ]) {
    expect(isTransientApiError(new Error(message))).toBe(false);
  }
});

test("never treats a timeout as transient (timeouts must abandon, not retry)", () => {
  // Its message mentions "timed out", but a timeout means abandon the pass.
  expect(isTransientApiError(new AgentTimeoutError("correctness", 15))).toBe(false);
});

test("tolerates non-Error thrown values", () => {
  expect(isTransientApiError("429 rate limit")).toBe(true);
  expect(isTransientApiError(undefined)).toBe(false);
  expect(isTransientApiError({ nope: true })).toBe(false);
});

// ---- stall detection (see STALL_MS in opencode.ts) ----
//
// Motivating incident: eas-cli#4084, where the cross-file pass ran 7 reads in its
// first 6 seconds and then sat silent for 25 minutes with ZERO tokens recorded. The
// fingerprint is what lets the poll loop tell that apart from a slow investigation.

/** The shape pollForCompletion sees: an in-progress assistant message. */
function message(parts: unknown[], tokens?: Record<string, unknown>): any {
  return { info: { role: "assistant", cost: 0, tokens }, parts };
}

test("fingerprint is stable while a reply is unchanged (a wedged request)", () => {
  const wedged = () =>
    message([{ type: "tool", callID: "c1", state: { status: "completed" } }], {
      input: 0,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    });
  // Two independent polls of the same untouched message must agree, or the watchdog
  // would keep resetting itself and never fire.
  expect(progressFingerprint(wedged())).toBe(progressFingerprint(wedged()));
});

test("fingerprint changes on a new tool call", () => {
  const before = message([{ type: "tool", callID: "c1", state: { status: "completed" } }]);
  const after = message([
    { type: "tool", callID: "c1", state: { status: "completed" } },
    { type: "tool", callID: "c2", state: { status: "running" } },
  ]);
  expect(progressFingerprint(after)).not.toBe(progressFingerprint(before));
});

test("fingerprint changes as a tool advances pending → running → completed", () => {
  const at = (status: string) => message([{ type: "tool", callID: "c1", state: { status } }]);
  const seen = new Set(["pending", "running", "completed"].map((s) => progressFingerprint(at(s))));
  expect(seen.size).toBe(3);
});

test("fingerprint changes as text and reasoning stream in", () => {
  const short = message([{ type: "text", text: "abc" }]);
  const longer = message([{ type: "text", text: "abcdef" }]);
  expect(progressFingerprint(longer)).not.toBe(progressFingerprint(short));

  const reasoning = message([{ type: "reasoning", text: "hmm" }]);
  const moreReasoning = message([{ type: "reasoning", text: "hmm, and" }]);
  expect(progressFingerprint(moreReasoning)).not.toBe(progressFingerprint(reasoning));
});

test("fingerprint changes on token growth alone (no visible parts)", () => {
  // A reply can burn reasoning tokens without emitting a part; that is still progress.
  const before = message([], { input: 100, output: 0, reasoning: 0, cache: { read: 0 } });
  const after = message([], { input: 100, output: 0, reasoning: 512, cache: { read: 0 } });
  expect(progressFingerprint(after)).not.toBe(progressFingerprint(before));
});

test("fingerprint tolerates a message with no parts or tokens", () => {
  expect(progressFingerprint({})).toBe(progressFingerprint({}));
  expect(typeof progressFingerprint({})).toBe("string");
});

test("AgentTimeoutError distinguishes a stall from non-convergence", () => {
  const stalled = new AgentTimeoutError("cross-cutting", 25, 0, undefined, "stall");
  expect(stalled.reason).toBe("stall");
  expect(stalled.message).toContain("silent");
  // A stall is still not retryable by the transient-error path (promptAgent already
  // retried it once from a clean session).
  expect(isTransientApiError(stalled)).toBe(false);

  const wandered = new AgentTimeoutError("correctness", 15);
  expect(wandered.reason).toBe("time");
  expect(wandered.message).toContain("timed out");
});

test("stall window never outlasts the pass it guards", () => {
  const MIN = 60_000;
  // Long passes (chunk 15m, the elastic cross-file pass): the full 4m window.
  expect(stallWindowMs(15 * MIN)).toBe(4 * MIN);
  expect(stallWindowMs(50 * MIN)).toBe(4 * MIN);
  // Short passes get a proportional window instead of none: the 3m verifier and the
  // 4m no-tools fallback would otherwise hit their deadline first and go unprotected.
  expect(stallWindowMs(3 * MIN)).toBe(1.5 * MIN);
  expect(stallWindowMs(4 * MIN)).toBe(2 * MIN);
  // Floored, so a very short cap still allows a slow first token.
  expect(stallWindowMs(20_000)).toBe(30_000);
  // Invariant across the range: the watchdog fires before the deadline, never after.
  for (const cap of [30_000, MIN, 3 * MIN, 10 * MIN, 60 * MIN]) {
    expect(stallWindowMs(cap)).toBeLessThanOrEqual(Math.max(cap, 30_000));
  }
});

test("a stall is retried exactly once, and only with budget left to land it", () => {
  const MIN = 60_000;
  // First stall with most of the window left → clean-slate retry.
  expect(stallAction(0, 20 * MIN)).toBe("retry");
  // Stalled again → salvage. A second wedged attempt would spend the rest of the
  // pass's window, which is precisely the failure this mechanism exists to end.
  expect(stallAction(1, 20 * MIN)).toBe("soft-land");
  expect(stallAction(2, 20 * MIN)).toBe("soft-land");
  // Too little left for a fresh attempt to plausibly finish → salvage now.
  expect(stallAction(0, 2 * MIN)).toBe("soft-land");
  expect(stallAction(0, 0)).toBe("soft-land");
  // The threshold must exceed one full stall window, or the retry could only ever
  // stall again before it had a chance to produce anything.
  expect(stallAction(0, 4 * MIN)).toBe("soft-land");
  expect(stallAction(0, 6 * MIN)).toBe("retry");
});

// ---- model preflight ----
//
// A wrong model id hits every pass identically, so it must be caught ONCE up front
// rather than N times as indistinguishable coverage gaps. Motivating failure: a stale
// global `opencode` rejecting `anthropic/claude-opus-4-8` with "Did you mean:
// claude-opus-4-8" — a real config/version problem buried in per-pass noise.

const AVAILABLE = {
  anthropic: ["claude-opus-5", "claude-sonnet-5", "claude-haiku-4-5"],
  openai: ["gpt-5.5"],
};

test("resolvable models produce no complaints", () => {
  expect(
    findUnknownModels(["anthropic/claude-sonnet-5", "anthropic/claude-opus-5"], AVAILABLE),
  ).toEqual([]);
});

test("unknown provider is reported with the providers that do exist", () => {
  const [problem] = findUnknownModels(["bedrock/claude-sonnet-5"], AVAILABLE);
  expect(problem?.reason).toBe("provider");
  expect(problem?.suggestions).toEqual(["anthropic", "openai"]);
});

test("unknown model suggests near matches from that provider", () => {
  const [problem] = findUnknownModels(["anthropic/claude-sonnet-9"], AVAILABLE);
  expect(problem?.reason).toBe("model");
  // Prefix-matched against the requested id, so the suggestions are the plausible ones.
  expect(problem?.suggestions).toEqual(["claude-haiku-4-5", "claude-opus-5", "claude-sonnet-5"]);
});

test("a bare model id (no provider) is reported, not silently accepted", () => {
  // "claude-sonnet-5" alone is not a valid OpenCode id; it must be provider/model.
  const [problem] = findUnknownModels(["claude-sonnet-5"], AVAILABLE);
  expect(problem?.reason).toBe("provider");
});

test("only the FIRST slash splits provider from model", () => {
  // openrouter-style ids contain a slash in the model half; splitting on every slash
  // would make a valid id look unknown.
  const available = { openrouter: ["anthropic/claude-sonnet-5"] };
  expect(findUnknownModels(["openrouter/anthropic/claude-sonnet-5"], available)).toEqual([]);
});

test("duplicate model ids are reported once", () => {
  const problems = findUnknownModels(["x/y", "x/y", "x/y"], AVAILABLE);
  expect(problems).toHaveLength(1);
});

test("a refused credential blames the credential, not the model id", () => {
  const unknown = findUnknownModels(
    ["anthropic/claude-sonnet-5", "anthropic/claude-opus-5"],
    { openai: ["gpt-5.5"] },
    "anthropic",
  );
  expect(unknown.every((entry) => entry.reason === "credential")).toBe(true);
  const text = formatUnknownModels(unknown, {
    mode: "oauth",
    provider: "anthropic",
    tokenEnv: "ANTHROPIC_OAUTH_API_KEY",
  });
  // The credential is usually FINE — that must be stated before "your token is
  // wrong" (naming the token first sent us to re-issue two perfectly good ones).
  // No anthropic-specific advice anymore: anthropic models never reach the
  // OpenCode preflight (they route to the Claude Code engine), so the generic
  // wrong-mode guidance is all that remains.
  expect(text).toContain("credential itself is often FINE");
  expect(text).toContain("wrong for the mode");
  expect(text).toContain("ANTHROPIC_OAUTH_API_KEY");
  // …and it must NOT read as "your model id is wrong", which is the wrong hunt.
  expect(text).not.toContain("no such model");
});

test("a credentialed provider that IS present is not flagged", () => {
  expect(
    findUnknownModels(
      ["anthropic/claude-sonnet-5"],
      { anthropic: ["claude-sonnet-5"] },
      "anthropic",
    ),
  ).toEqual([]);
});

test("the error text names the fix, not just the failure", () => {
  const text = formatUnknownModels(findUnknownModels(["anthropic/claude-sonnet-9"], AVAILABLE));
  expect(text).toContain("anthropic/claude-sonnet-9");
  expect(text).toContain("claude-sonnet-5");
  expect(text).toContain("config.jsonc");
  expect(text).toContain("ecr doctor");
});

// ---- buildOpencodeConfig: synthesized upstream-alias providers ----

test("an upstream-alias auth entry synthesizes a provider block with exactly the referenced models", () => {
  const config = configWith({
    agents: [
      { id: "correctness", model: "openai/gpt-5.5" },
      { id: "security", model: "openai-api/gpt-5.5-pro" },
    ],
    coordinatorModel: "openai-api/gpt-5.5-pro",
    auth: [
      { mode: "oauth", provider: "openai", tokenEnv: "CODEX_TOKEN" },
      { mode: "api-key", provider: "openai-api", tokenEnv: "OPENAI_API_KEY", upstream: "openai" },
    ],
  });
  const opencode = buildOpencodeConfig(config) as {
    provider?: Record<string, { npm: string; options: { apiKey: string }; models: object }>;
  };
  const alias = opencode.provider?.["openai-api"];
  expect(alias).toBeDefined();
  expect(alias!.npm).toBe("@ai-sdk/openai");
  // The key is read straight from the configured env var, never inlined.
  expect(alias!.options.apiKey).toBe("{env:OPENAI_API_KEY}");
  // Only the ids the roster actually references — the bare model id, provider stripped.
  expect(Object.keys(alias!.models)).toEqual(["gpt-5.5-pro"]);
  // The real "openai" provider is NOT synthesized — the oauth credential owns it.
  expect(opencode.provider?.openai).toBeUndefined();
});

test("Meta auth synthesizes the public Muse 1.3 Responses provider without embedding its key", () => {
  const config = configWith({
    agents: [{ id: "correctness", model: "meta/muse-spark-1.3" }],
    coordinatorModel: "meta/muse-spark-1.3-contributor",
    auth: [{ mode: "api-key", provider: "meta", tokenEnv: "META_API_KEY" }],
  });
  const opencode = buildOpencodeConfig(config) as {
    provider?: Record<
      string,
      {
        npm: string;
        options: { baseURL: string; apiKey: string };
        models: Record<
          string,
          {
            reasoning?: boolean;
            limit?: { context: number; output: number };
            options?: Record<string, unknown>;
          }
        >;
      }
    >;
  };
  const meta = opencode.provider?.meta;
  expect(meta).toBeDefined();
  expect(meta!.npm).toBe("@ai-sdk/openai");
  expect(meta!.options).toEqual({
    baseURL: META_MODEL_API_BASE_URL,
    apiKey: "{env:META_API_KEY}",
  });
  expect(Object.keys(meta!.models)).toEqual(["muse-spark-1.3", "muse-spark-1.3-contributor"]);
  expect(meta!.models["muse-spark-1.3"]?.reasoning).toBe(true);
  expect(meta!.models["muse-spark-1.3"]?.limit).toEqual({
    context: 1_048_576,
    output: 1_048_576,
  });
  expect(meta!.models["muse-spark-1.3"]?.options).toMatchObject({
    reasoningEffort: "high",
    include: ["reasoning.encrypted_content"],
  });
  expect(meta!.models["muse-spark-1.3-contributor"]?.reasoning).toBe(true);
});

test("a Meta-named upstream alias does not redirect the upstream credential to Meta", () => {
  const config = configWith({
    agents: [{ id: "correctness", model: "meta/muse-spark-1.2" }],
    coordinatorModel: "meta/muse-spark-1.2",
    auth: [
      {
        mode: "api-key",
        provider: "meta",
        tokenEnv: "CLAUDE_CODE_REVIEW_SHARED_API_TOKEN",
        upstream: "anthropic",
      },
    ],
  });
  const opencode = buildOpencodeConfig(config) as {
    provider?: Record<
      string,
      { npm: string; options: { apiKey: string; baseURL?: string }; models: object }
    >;
  };
  const alias = opencode.provider?.meta;
  expect(alias).toBeDefined();
  expect(alias!.npm).toBe("@ai-sdk/anthropic");
  expect(alias!.options).toEqual({ apiKey: "{env:CLAUDE_CODE_REVIEW_SHARED_API_TOKEN}" });
  expect(alias!.options.baseURL).toBeUndefined();
  expect(Object.keys(alias!.models)).toEqual(["muse-spark-1.2"]);
});

test("Meta provider registers future model families neutrally and only for the meta prefix", () => {
  const config = configWith({
    agents: [
      { id: "correctness", model: "meta/muse-foo" },
      { id: "security", model: "openai/muse-foo" },
    ],
    coordinatorModel: "meta/a-future-family-2",
    auth: [{ mode: "api-key", provider: "meta", tokenEnv: "META_API_KEY" }],
  });
  const opencode = buildOpencodeConfig(config) as {
    provider?: Record<string, { models: Record<string, unknown> }>;
  };
  expect(opencode.provider?.meta?.models).toEqual({
    "muse-foo": {},
    "a-future-family-2": {},
  });
});

test("xAI auth does not synthesize a provider block", () => {
  for (const auth of [
    [{ mode: "oauth" as const, provider: "xai", tokenEnv: "XAI_OAUTH_ACCESS_TOKEN" }],
    [{ mode: "api-key" as const, provider: "xai", tokenEnv: "XAI_API_KEY" }],
  ]) {
    const opencode = buildOpencodeConfig(
      configWith({
        agents: [{ id: "correctness", model: "xai/grok-4.7" }],
        coordinatorModel: "xai/grok-4.7",
        auth,
      }),
    ) as { provider?: Record<string, unknown> };
    expect(opencode.provider?.xai).toBeUndefined();
  }
});

test("buildOpencodeConfig registers the no-tools stack verifier (empty tool list)", () => {
  const opencode = buildOpencodeConfig(configWith({})) as {
    agent: Record<string, { tools: Record<string, boolean> }>;
  };
  const stackVerifier = opencode.agent[STACK_VERIFIER_AGENT];
  expect(stackVerifier).toBeDefined();
  // Every tool disabled — the patch is inlined, so it must never read the disk.
  expect(Object.values(stackVerifier!.tools).every((enabled) => enabled === false)).toBe(true);
});

test("buildOpencodeConfig grants the bundled MCP only to reviewer roles", () => {
  const runtime = {
    command: "/trusted/node",
    args: ["/trusted/research.js", "serve"],
    environment: { BRAVE_SEARCH_API_KEY: "not-rendered-to-model" },
    auditPath: "/tmp/audit.jsonl",
    claudeConfigPath: "/tmp/mcp.json",
    cleanup: async () => {},
  };
  const opencode = buildOpencodeConfig(configWith({}), runtime) as {
    agent: Record<string, { tools: Record<string, boolean> }>;
    mcp: Record<string, unknown>;
  };
  expect(opencode.mcp.platform_docs).toEqual({
    type: "local",
    command: ["/trusted/node", "/trusted/research.js", "serve"],
    environment: { BRAVE_SEARCH_API_KEY: "not-rendered-to-model" },
    enabled: true,
    timeout: 15_000,
  });
  for (const name of ["platform_docs_search_platform_docs", "platform_docs_fetch_platform_doc"]) {
    expect(opencode.agent.correctness!.tools[name]).toBe(true);
    expect(opencode.agent["cross-cutting"]!.tools[name]).toBe(true);
    expect(opencode.agent.verifier!.tools[name]).toBe(false);
    expect(opencode.agent[STACK_VERIFIER_AGENT]!.tools[name]).toBe(false);
    expect(opencode.agent.coordinator!.tools[name]).toBe(false);
  }
});

test("buildOpencodeConfig turns a configured MCP server off, then on for granted agents only", () => {
  const config = {
    ...configWith({
      agents: [
        { id: "deep", model: "openai/gpt-5.5" },
        { id: "security", model: "openai/gpt-5.5" },
      ],
    }),
    mcpServers: {
      sandbox: {
        url: "https://sandbox.example/mcp",
        tokenEnv: "REVIEW_SANDBOX_TOKEN",
        tools: ["sandbox_exec"],
        agents: ["deep", "verifier"],
        timeoutMs: 120_000,
      },
    },
  } as unknown as LoadedConfig;
  const proxy = {
    servers: config.mcpServers!,
    auditPath: "/private/audit.jsonl",
    claudeConfigPaths: new Map(),
    commands: new Map([["sandbox", ["/node", "/proxy/cli.js", "/private/sandbox.settings.json"]]]),
    cleanup: async () => {},
  };
  const opencode = buildOpencodeConfig(config, undefined, proxy) as {
    tools: Record<string, boolean>;
    agent: Record<string, { tools: Record<string, boolean> }>;
    mcp: Record<string, unknown>;
  };
  // The engine starts the local proxy. It never gets the url or the token.
  expect(opencode.mcp.sandbox).toEqual({
    type: "local",
    command: ["/node", "/proxy/cli.js", "/private/sandbox.settings.json"],
    enabled: true,
    // OpenCode applies this to each call, so it outlasts the proxy's own deadline.
    timeout: 135_000,
  });
  expect(JSON.stringify(opencode)).not.toContain("REVIEW_SANDBOX_TOKEN");
  const withoutProxy = buildOpencodeConfig(config) as {
    mcp?: Record<string, unknown>;
    agent: Record<string, { tools: Record<string, boolean> }>;
  };
  expect(withoutProxy.mcp).toBeUndefined();
  expect(withoutProxy.agent.deep!.tools.sandbox_sandbox_exec).toBeUndefined();
  expect(opencode.tools["sandbox_*"]).toBe(false);
  expect(opencode.agent.deep!.tools.sandbox_sandbox_exec).toBe(true);
  expect(opencode.agent.verifier!.tools.sandbox_sandbox_exec).toBe(true);
  expect(opencode.agent.adjudicator!.tools.sandbox_sandbox_exec).toBeUndefined();
  // The adjudicator keeps the verifier's read-only tools, without its MCP grant.
  const { sandbox_sandbox_exec: _granted, ...verifierRepoTools } = opencode.agent.verifier!.tools;
  expect(opencode.agent.adjudicator!.tools).toEqual(verifierRepoTools);
  expect(verifierRepoTools.read).toBe(true);
  expect(opencode.agent.security!.tools.sandbox_sandbox_exec).toBeUndefined();
  expect(opencode.agent.deep!.tools.sandbox_destroy_sandbox).toBeUndefined();
});

test("no upstream aliases ⇒ no provider key in the OpenCode config at all", () => {
  const opencode = buildOpencodeConfig(configWith({})) as Record<string, unknown>;
  expect("provider" in opencode).toBe(false);
});

test("an unknown upstream falls back to the openai-compatible SDK", () => {
  const config = configWith({
    agents: [{ id: "correctness", model: "proxyprov/some-model" }],
    auth: [
      { mode: "api-key", provider: "proxyprov", tokenEnv: "PROXY_KEY", upstream: "somegateway" },
    ],
  });
  const opencode = buildOpencodeConfig(config) as {
    provider?: Record<string, { npm: string }>;
  };
  expect(opencode.provider?.proxyprov?.npm).toBe("@ai-sdk/openai-compatible");
});

test("resolveOpencodeCli: resolves the bundled shim to an absolute path, never a bare `opencode`", async () => {
  const cli = await resolveOpencodeCli();
  // opencode-ai is a dependency, so the bundled shim resolves in this repo.
  expect(cli).not.toBeNull();
  expect(path.isAbsolute(cli!)).toBe(true);
  expect(path.basename(cli!)).toBe("opencode");
  // The shim from OUR dependency tree (node_modules/.bin), resolved relative to the
  // module rather than cwd — so a PR-committed `opencode` at the reviewed cwd can never
  // be what a doctor/setup-auth spawn picks up. Reverting to a bare "opencode" fails here.
  expect(cli).toContain(`${path.sep}.bin${path.sep}`);
});

describe("Waiting for the OpenCode server to stop", () => {
  const listen = async (): Promise<{ url: string; close: () => void }> => {
    const server = createServer((_request, response) => response.end("ok"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    return {
      url: `http://127.0.0.1:${port}`,
      close: () => {
        server.close();
        server.closeAllConnections();
      },
    };
  };

  it("should return when nothing answers any more", async () => {
    const server = await listen();
    const started = Date.now();
    setTimeout(server.close, 250);
    await serverStopped(server.url, 5000);
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(200);
    expect(waited).toBeLessThan(3000);
  });

  it("should give up after the time limit when the server keeps answering", async () => {
    const server = await listen();
    const started = Date.now();
    try {
      await serverStopped(server.url, 300);
    } finally {
      server.close();
    }
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(300);
    expect(waited).toBeLessThan(3000);
  });
});

describe("Recording an OpenCode pass for the session archive", () => {
  /**
   * A handle whose server answers each prompt with the next text of `replies`.
   * `created` lists the session ids in the order they were opened.
   */
  function scriptedHandle(replies: string[]): { handle: OpencodeHandle; created: string[] } {
    const sessions = new Map<string, unknown[]>();
    const created: string[] = [];
    const client = {
      session: {
        create: async () => {
          const id = `ses_scripted${created.length + 1}`;
          created.push(id);
          sessions.set(id, []);
          return { data: { id } };
        },
        promptAsync: async ({ path: { id } }: { path: { id: string } }) => {
          sessions.get(id)?.push(
            { info: { role: "user" }, parts: [] },
            {
              info: { role: "assistant", time: { completed: Date.now() }, cost: 0 },
              parts: [{ type: "text", text: replies.shift() ?? "" }],
            },
          );
          return { data: {} };
        },
        messages: async ({ path: { id } }: { path: { id: string } }) => ({
          data: sessions.get(id) ?? [],
        }),
        abort: async () => ({ data: true }),
      },
    };
    const handle = {
      client,
      url: "",
      close: () => {},
      rateLimit: new RateLimitWatch(),
      capture: createSessionCapture(),
    } as unknown as OpencodeHandle;
    return { handle, created };
  }
  const args = {
    agent: "correctness",
    system: "SYS",
    text: "the task",
    title: "review-correctness-c0",
  };
  const parse = (text: string): { ok: boolean } => JSON.parse(text) as { ok: boolean };

  it("should note the session whose reply parsed", async () => {
    const { handle, created } = scriptedHandle(['{"ok":true}']);
    expect((await promptAndParse(handle, args, parse)).value).toEqual({ ok: true });
    expect(created).toEqual(["ses_scripted1"]);
    expect(handle.capture?.orderedPasses()).toMatchObject([
      {
        agent: "correctness",
        title: "review-correctness-c0",
        source: "opencode",
        sessionId: "ses_scripted1",
      },
    ]);
  }, 20_000);

  it("should note the same session when its second reply parses", async () => {
    const { handle, created } = scriptedHandle(["not json", '{"ok":true}']);
    await promptAndParse(handle, args, parse);
    expect(created).toEqual(["ses_scripted1"]);
    expect(handle.capture?.orderedPasses().map((pass) => pass.sessionId)).toEqual([
      "ses_scripted1",
    ]);
  }, 20_000);

  it("should note only the new session when the first session never parses", async () => {
    const { handle, created } = scriptedHandle(["not json", "still not json", '{"ok":true}']);
    await promptAndParse(handle, args, parse);
    expect(created).toEqual(["ses_scripted1", "ses_scripted2"]);
    expect(handle.capture?.orderedPasses().map((pass) => pass.sessionId)).toEqual([
      "ses_scripted2",
    ]);
  }, 20_000);

  it("should note nothing when no reply parses", async () => {
    const { handle } = scriptedHandle(["not json", "still not json", "never json"]);
    await expect(promptAndParse(handle, args, parse)).rejects.toThrow(
      /did not return parseable JSON/,
    );
    expect(handle.capture?.count).toBe(0);
  }, 20_000);
});

test("opencodeEffortStyle: OpenAI, Google and xAI families take a level; others do not", () => {
  const alias = [
    { provider: "openai-api", mode: "api-key", tokenEnv: "OPENAI_API_KEY", upstream: "openai" },
    { provider: "claude-api", mode: "api-key", tokenEnv: "ANTHROPIC_KEY_2", upstream: "anthropic" },
    // ecr builds this alias with the OpenAI-compatible adapter, not Google's.
    { provider: "gemini-api", mode: "api-key", tokenEnv: "GEMINI_KEY_2", upstream: "google" },
    // Also OpenAI-compatible, not xAI's adapter.
    { provider: "xai-api", mode: "api-key", tokenEnv: "XAI_KEY_2", upstream: "xai" },
  ] as unknown as LoadedConfig["auth"];
  expect(opencodeEffortStyle("openai/gpt-6.2-astra", [])).toBe("openai");
  expect(opencodeEffortStyle("openai-api/gpt-5.5-pro", alias)).toBe("openai");
  expect(opencodeEffortStyle("openai-api/gpt-5.5-pro", [])).toBeNull();
  expect(opencodeEffortStyle("google/gemini-4-neon", [])).toBe("google");
  expect(opencodeEffortStyle("google-vertex/gemini-4-neon", [])).toBe("google");
  expect(opencodeEffortStyle("claude-api/claude-opus-5-5", alias)).toBeNull();
  expect(opencodeEffortStyle("gemini-api/gemini-4-neon", alias)).toBeNull();
  expect(opencodeEffortStyle("xai-api/grok-4.7", alias)).toBeNull();
  expect(opencodeEffortStyle("meta/muse-spark-1.3", [])).toBeNull();
  expect(opencodeEffortStyle("gpt-6.2-astra", [])).toBeNull();
  expect(opencodeEffortStyle("xai/grok-4.7", [])).toBe("xai");
  // Gemini 2.5 and older take a thinking budget, not a level.
  expect(opencodeEffortStyle("google/gemini-2.5-flash", [])).toBe("google-budget");
  expect(opencodeEffortStyle("google-vertex/gemini-2.5-pro", [])).toBe("google-budget");
  expect(opencodeEffortStyle("google/gemini-1.5-pro", [])).toBe("google-budget");
  expect(opencodeEffortStyle("google/gemini-3-pro", [])).toBe("google");
  // Vertex also serves Claude, on the Anthropic adapter, which ignores thinkingConfig.
  expect(opencodeEffortStyle("google-vertex/claude-opus-5-5@default", [])).toBeNull();
});

test("buildOpencodeConfig passes a reviewer's effort as its provider's option, and only a reviewer's", () => {
  const opencode = buildOpencodeConfig(
    configWith({
      agents: [
        { id: "astra", model: "openai/gpt-6.2-astra", effort: "xhigh" },
        { id: "neon", model: "google/gemini-4-neon", effort: "low" },
        { id: "neon-x", model: "google/gemini-4-neon", effort: "xhigh" },
        { id: "vertex-max", model: "google-vertex/gemini-4-neon", effort: "max" },
        { id: "muse", model: "meta/muse-spark-1.3", effort: "high" },
        { id: "plain", model: "openai/gpt-6.2-astra" },
        { id: "verifier", model: "openai/gpt-6.2-astra", effort: "max" },
      ],
    }),
  ) as { agent: Record<string, Record<string, unknown>> };
  expect(opencode.agent.astra!.reasoningEffort).toBe("xhigh");
  expect(opencode.agent.astra!.thinkingConfig).toBeUndefined();
  expect(opencode.agent.neon!.thinkingConfig).toEqual({ thinkingLevel: "low" });
  expect(opencode.agent.neon!.reasoningEffort).toBeUndefined();
  // The pinned Google adapter rejects xhigh and max, so they get no key at all.
  for (const id of [
    "neon-x",
    "vertex-max",
    "muse",
    "plain",
    VERIFIER_AGENT,
    CROSS_CUTTING_AGENT,
    "coordinator",
  ]) {
    expect(opencode.agent[id]!.reasoningEffort, id).toBeUndefined();
    expect(opencode.agent[id]!.thinkingConfig, id).toBeUndefined();
  }
});

test("buildOpencodeConfig gives no level to a reviewer that shares an OpenCode built-in agent id", () => {
  const opencode = buildOpencodeConfig(
    configWith({
      agents: [
        { id: "compaction", model: "openai/gpt-6.2-astra", effort: "xhigh" },
        { id: "title", model: "google/gemini-4-neon", effort: "low" },
        { id: "astra", model: "openai/gpt-6.2-astra", effort: "xhigh" },
      ],
    }),
  ) as { agent: Record<string, Record<string, unknown>> };
  // OpenCode also runs these for other sessions (compaction, titles), so no level there.
  expect(opencode.agent.compaction!.reasoningEffort).toBeUndefined();
  expect(opencode.agent.title!.thinkingConfig).toBeUndefined();
  expect(opencode.agent.astra!.reasoningEffort).toBe("xhigh");
  expect([...OPENCODE_BUILTIN_AGENTS].sort()).toEqual([
    "build",
    "compaction",
    "explore",
    "general",
    "plan",
    "summary",
    "title",
  ]);
});

test("buildOpencodeConfig passes a Grok reviewer's level as reasoningEffort", () => {
  const opencode = buildOpencodeConfig(
    configWith({ agents: [{ id: "grok", model: "xai/grok-4.7", effort: "xhigh" }] }),
  ) as { agent: Record<string, Record<string, unknown>> };
  expect(opencode.agent.grok!.reasoningEffort).toBe("xhigh");
  expect(opencode.agent.grok!.thinkingConfig).toBeUndefined();
});

test("buildOpencodeConfig: no level for Gemini 2.5 or Claude on Vertex, and no variant override", () => {
  const opencode = buildOpencodeConfig(
    configWith({
      agents: [
        { id: "flash", model: "google-vertex/gemini-2.5-flash", effort: "high" },
        { id: "vertex-claude", model: "google-vertex/claude-opus-5-5@default", effort: "high" },
        { id: "neon", model: "google/gemini-4-neon", effort: "low" },
        { id: "astra", model: "openai/gpt-6.2-astra", effort: "xhigh" },
      ],
    }),
  ) as { agent: Record<string, Record<string, unknown>> };
  expect(opencode.agent.flash!.thinkingConfig).toBeUndefined();
  expect(opencode.agent["vertex-claude"]!.thinkingConfig).toBeUndefined();
  expect(opencode.agent.neon!.thinkingConfig).toEqual({ thinkingLevel: "low" });
  // ecr never clears a variant: one from the developer's OpenCode config keeps all its options.
  for (const id of ["flash", "vertex-claude", "neon", "astra"]) {
    expect("variant" in opencode.agent[id]!, id).toBe(false);
  }
});
