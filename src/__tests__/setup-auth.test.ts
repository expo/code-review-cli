import { test, expect } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  planFromAuth,
  exportLine,
  opencodeAuthJsonPath,
  accessTokenFromStore,
  opencodeLoginEnv,
  remainingLabel,
  setupAuthCommand,
  superGrokTokenComplaint,
  superGrokLoginExportError,
  SUPERGROK_LOGIN_ARGS,
} from "../commands/setup-auth.js";
import { CONFIG_DIRNAME } from "../config/load.js";

test("plan: the mixed setup needs one ChatGPT login and one manual key", () => {
  const plan = planFromAuth([
    { provider: "openai", mode: "oauth", tokenEnv: "CODEX_OAUTH_ACCESS_TOKEN" },
    { provider: "openai-api", mode: "api-key", tokenEnv: "OPENAI_API_KEY", upstream: "openai" },
  ]);
  expect(plan.chatgptLogin).toEqual({ tokenEnv: "CODEX_OAUTH_ACCESS_TOKEN" });
  expect(plan.manualKeys).toEqual([
    { provider: "openai-api", tokenEnv: "OPENAI_API_KEY", upstream: "openai" },
  ]);
  expect(plan.unsupported).toEqual([]);
});

test("plan: Meta Model API is a manual API key setup", () => {
  const plan = planFromAuth([{ provider: "meta", mode: "api-key", tokenEnv: "META_API_KEY" }]);
  expect(plan.manualKeys).toEqual([
    { provider: "meta", tokenEnv: "META_API_KEY", upstream: undefined },
  ]);
  expect(plan.unsupported).toEqual([]);
});

test("plan: an anthropic entry (any mode) → claudeLogin; api-key without tokenEnv needs nothing", () => {
  const plan = planFromAuth([
    // Mode is irrelevant for anthropic — it is always served by the Claude Code CLI.
    { provider: "anthropic", mode: "oauth", tokenEnv: "CLAUDE_CODE_OAUTH_TOKEN" },
    // Relies on OpenCode's own login — nothing for setup-auth to do.
    { provider: "openai", mode: "api-key" },
  ]);
  expect(plan.claudeLogin).toEqual({ tokenEnv: "CLAUDE_CODE_OAUTH_TOKEN" });
  expect(plan.chatgptLogin).toBeUndefined();
  expect(plan.manualKeys).toEqual([]);
  expect(plan.unsupported).toEqual([]);
});

test("plan: an anthropic entry becomes a claudeLogin (default env when tokenEnv omitted)", () => {
  const explicit = planFromAuth([
    { provider: "anthropic", mode: "api-key", tokenEnv: "CLAUDE_CODE_OAUTH_TOKEN" },
  ]);
  expect(explicit.claudeLogin).toEqual({ tokenEnv: "CLAUDE_CODE_OAUTH_TOKEN" });
  // No tokenEnv → the default env name, and it is not misfiled as a manual key.
  const defaulted = planFromAuth([{ provider: "anthropic", mode: "api-key" }]);
  expect(defaulted.claudeLogin).toEqual({ tokenEnv: "CLAUDE_CODE_OAUTH_TOKEN" });
  expect(defaulted.manualKeys).toEqual([]);
  expect(defaulted.unsupported).toEqual([]);
});

test("plan: an anthropic/… model triggers claudeLogin even with no anthropic auth entry", () => {
  // The engine is inferred from the model, so an anthropic model needs the Claude
  // subscription login even when the auth block names no anthropic entry.
  const plan = planFromAuth(
    [{ provider: "openai", mode: "api-key" }],
    ["anthropic/claude-opus-5", "openai/gpt-5.5"],
  );
  expect(plan.claudeLogin).toEqual({ tokenEnv: "CLAUDE_CODE_OAUTH_TOKEN" });
  expect(plan.unsupported).toEqual([]);
});

test("plan: xAI oauth is a SuperGrok login and an xAI API key stays manual", () => {
  const oauth = planFromAuth([
    { provider: "xai", mode: "oauth", tokenEnv: "XAI_OAUTH_ACCESS_TOKEN" },
  ]);
  expect(oauth.grokLogin).toEqual({ tokenEnv: "XAI_OAUTH_ACCESS_TOKEN" });
  expect(oauth.chatgptLogin).toBeUndefined();
  expect(oauth.manualKeys).toEqual([]);
  expect(oauth.unsupported).toEqual([]);

  // No tokenEnv: the review rejects this config, so setup-auth must not pretend
  // the export line is enough. Same rule as the openai oauth branch.
  const missing = planFromAuth([{ provider: "xai", mode: "oauth" }]);
  expect(missing.grokLogin).toBeUndefined();
  expect(missing.unsupported).toEqual([{ provider: "xai", mode: "oauth" }]);

  const key = planFromAuth([{ provider: "xai", mode: "api-key", tokenEnv: "XAI_API_KEY" }]);
  expect(key.grokLogin).toBeUndefined();
  expect(key.manualKeys).toEqual([
    { provider: "xai", tokenEnv: "XAI_API_KEY", upstream: undefined },
  ]);
  expect(key.unsupported).toEqual([]);
  expect(key.refused).toEqual([]);
});

test("plan: an api-key entry on the SuperGrok token env is refused, not a manual key", () => {
  const plan = planFromAuth([
    { provider: "xai", mode: "api-key", tokenEnv: "XAI_OAUTH_ACCESS_TOKEN" },
  ]);
  expect(plan.grokLogin).toBeUndefined();
  expect(plan.manualKeys).toEqual([]);
  expect(plan.refused.join("\n")).toContain('"mode": "oauth"');
});

test("plan: a non-xai entry that names an xAI credential is refused", () => {
  const key = planFromAuth([{ provider: "openai", mode: "api-key", tokenEnv: "XAI_API_KEY" }]);
  expect(key.manualKeys).toEqual([]);
  expect(key.chatgptLogin).toBeUndefined();
  expect(key.refused.join("\n")).toContain("xai's");

  const alias = planFromAuth([
    { provider: "openrouter", mode: "api-key", tokenEnv: "XAI_API_KEY", upstream: "xai" },
  ]);
  expect(alias.manualKeys).toEqual([]);
  expect(alias.refused.join("\n")).toContain("xai's");

  const oauth = planFromAuth([
    { provider: "openai", mode: "oauth", tokenEnv: "XAI_OAUTH_ACCESS_TOKEN" },
  ]);
  expect(oauth.chatgptLogin).toBeUndefined();
  expect(oauth.refused.join("\n")).toContain("xai's");
});

test("plan: a forbidden token env is refused instead of a success checkmark", () => {
  const plan = planFromAuth([{ provider: "openai", mode: "api-key", tokenEnv: "GITHUB_TOKEN" }]);
  expect(plan.manualKeys).toEqual([]);
  expect(plan.refused[0]).toContain("GITHUB_TOKEN");
});

test("SuperGrok login args select the device method and skip the menus", () => {
  expect(SUPERGROK_LOGIN_ARGS).toEqual([
    "auth",
    "login",
    "-p",
    "xai",
    "-m",
    "SuperGrok Subscription",
  ]);
});

test("the xAI export line is the access token and never the refresh token", () => {
  const exp = Math.floor(Date.now() / 1000) + 5 * 3600;
  const access = `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.sig`;
  const refresh = "refresh-secret-not-for-export";
  const stored = accessTokenFromStore({ xai: { type: "oauth", access, refresh } }, "xai");
  expect(stored?.token).toBe(access);
  const line = exportLine("XAI_OAUTH_ACCESS_TOKEN", stored!.token);
  expect(line).toContain(access);
  expect(line).not.toContain(refresh);
  expect(accessTokenFromStore({ xai: { type: "oauth", refresh } }, "xai")).toBeNull();
});

function superGrokJwt(secondsFromNow: number): string {
  const exp = Math.floor(Date.now() / 1000) + secondsFromNow;
  return `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.sig`;
}

test("a SuperGrok token is reused only when a review takes it without complaint", () => {
  const env = "XAI_OAUTH_ACCESS_TOKEN";
  expect(superGrokTokenComplaint(superGrokJwt(5 * 3600), env)).toBeNull();
  // The review names `ecr setup-auth` as the fix for each of these, so none may skip the sign-in.
  expect(superGrokTokenComplaint(superGrokJwt(-600), env)).toContain("EXPIRED");
  expect(superGrokTokenComplaint(superGrokJwt(60), env)).toContain("120 seconds");
  expect(superGrokTokenComplaint(superGrokJwt(90 * 60), env)).toContain("expires in");
  expect(superGrokTokenComplaint("x".repeat(80), env)).toContain("opaque");
});

test("a token just written by the SuperGrok login is exported only when a review accepts it", () => {
  const env = "XAI_OAUTH_ACCESS_TOKEN";
  const ready = {
    token: superGrokJwt(5 * 3600),
    expiresMs: Date.now() + 5 * 3600 * 1000,
  };
  expect(superGrokLoginExportError(ready, env)).toBeNull();
  expect(superGrokLoginExportError(null, env)).toContain("no live SuperGrok");

  const soon = {
    token: superGrokJwt(60),
    expiresMs: Date.now() + 60 * 1000,
  };
  const soonError = superGrokLoginExportError(soon, env);
  expect(soonError).toContain("120 seconds");
  expect(soonError).toContain("Nothing was exported");

  const warning = {
    token: superGrokJwt(90 * 60),
    expiresMs: Date.now() + 90 * 60 * 1000,
  };
  expect(superGrokLoginExportError(warning, env)).toContain("expires in");

  const opaque = { token: "x".repeat(80), expiresMs: Date.now() + 3600_000 };
  expect(superGrokLoginExportError(opaque, env)).toContain("opaque");
});

test("the remaining label uses minutes under an hour", () => {
  const now = Date.now();
  expect(remainingLabel(now + 30_000, now)).toBe("1 more minute(s)");
  expect(remainingLabel(now + 20 * 60_000, now)).toBe("20 more minute(s)");
  expect(remainingLabel(now + 5 * 3_600_000, now)).toBe("5 more hour(s)");
  expect(remainingLabel(now + 3 * 86_400_000, now)).toBe("3 more day(s)");
});

test("export line is single-quoted so shells never expand the value", () => {
  expect(exportLine("CODEX_OAUTH_ACCESS_TOKEN", "abc$HOME!x")).toBe(
    "export CODEX_OAUTH_ACCESS_TOKEN='abc$HOME!x'",
  );
});

test("export line escapes a single quote in the value", () => {
  expect(exportLine("XAI_OAUTH_ACCESS_TOKEN", "a'; touch /tmp/pwned; '")).toBe(
    String.raw`export XAI_OAUTH_ACCESS_TOKEN='a'\''; touch /tmp/pwned; '\'''`,
  );
});

test("OpenCode logins keep project config off", () => {
  // The login cwd is the temp dir, and OpenCode reads config from the cwd and its parents.
  expect(opencodeLoginEnv({ PATH: "/usr/bin" })).toEqual({
    PATH: "/usr/bin",
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  });
});

async function configRoot(auth: unknown): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "ecr-setup-auth-"));
  const dir = path.join(root, CONFIG_DIRNAME);
  await mkdir(path.join(dir, "agents"), { recursive: true });
  await writeFile(path.join(dir, "config.jsonc"), JSON.stringify({ auth }), "utf8");
  await writeFile(path.join(dir, "coordinator.md"), "Coordinator.", "utf8");
  await writeFile(path.join(dir, "agents", "review.md"), "Review.", "utf8");
  return root;
}

async function runSetupAuth(
  root: string,
): Promise<{ stdout: string; stderr: string; exitCode: number | undefined }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const writeOut = process.stdout.write;
  const writeErr = process.stderr.write;
  const cwd = process.cwd();
  const exitCode = process.exitCode;
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  process.chdir(root);
  // Node ignores an assignment of undefined, so start from a clean success code.
  process.exitCode = 0;
  try {
    await setupAuthCommand([]);
    return { stdout: stdout.join(""), stderr: stderr.join(""), exitCode: process.exitCode };
  } finally {
    process.stdout.write = writeOut;
    process.stderr.write = writeErr;
    process.chdir(cwd);
    // Undefined does not clear a code the command just set.
    process.exitCode = exitCode ?? 0;
  }
}

test("a refused-only auth plan is an error, not the no-setup message", async () => {
  const root = await configRoot({
    provider: "xai",
    mode: "api-key",
    tokenEnv: "XAI_OAUTH_ACCESS_TOKEN",
  });
  try {
    const result = await runSetupAuth(root);
    expect(result.stdout).not.toContain("needs no local credential setup");
    expect(result.stderr).toContain('Set "mode": "oauth"');
    expect(result.stderr).not.toContain("Nothing to add");
    expect(result.exitCode).toBe(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an api-key entry with no token env still needs no local setup", async () => {
  const root = await configRoot({ provider: "openai", mode: "api-key" });
  try {
    const result = await runSetupAuth(root);
    expect(result.stdout).toContain("needs no local credential setup");
    expect(result.exitCode).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("opencode auth.json path honors XDG_DATA_HOME and falls back to ~/.local/share", () => {
  expect(opencodeAuthJsonPath({ XDG_DATA_HOME: "/custom/data" })).toBe(
    "/custom/data/opencode/auth.json",
  );
  expect(opencodeAuthJsonPath({})).toContain("/.local/share/opencode/auth.json");
});
