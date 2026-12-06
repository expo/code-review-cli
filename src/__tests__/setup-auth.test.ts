import { spawn } from "node:child_process";
import { test, expect } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  parseCiSeedArgs,
  superGrokLoginInTemporaryStore,
  planFromAuth,
  exportLine,
  opencodeAuthJsonPath,
  accessTokenFromStore,
  opencodeLoginEnv,
  remainingLabel,
  setupAuthCommand,
  superGrokTokenComplaint,
  superGrokLoginExportError,
  ciSeedRejectedAccessError,
  ciSeedShortLivedAccessWarning,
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

test("plan: the SuperGrok refresh token env is refused for every provider", () => {
  const openai = planFromAuth([
    { provider: "openai", mode: "oauth", tokenEnv: "XAI_OAUTH_REFRESH_TOKEN" },
  ]);
  expect(openai.chatgptLogin).toBeUndefined();
  expect(openai.refused[0]).toContain("access token only");

  const xai = planFromAuth([
    { provider: "xai", mode: "oauth", tokenEnv: "XAI_OAUTH_REFRESH_TOKEN" },
  ]);
  expect(xai.grokLogin).toBeUndefined();
  expect(xai.refused[0]).toContain("access token only");
});

test("a refused CI seed token does not reuse the local setup-auth instructions", () => {
  const message = ciSeedRejectedAccessError({
    store: "expo/code-review-sessions",
    targets: ["expo/expo"],
  });
  expect(message).toContain("Nothing was written");
  expect(message).toContain("temporary login was discarded");
  expect(message).toContain(
    "ecr setup-auth --ci-store expo/code-review-sessions --ci-target expo/expo",
  );
  expect(message).not.toContain("OpenCode's store");
  expect(message).not.toContain("export");
});

test("a short-lived CI access token warns with the CI seed command", () => {
  const access = superGrokJwt(90 * 60);
  const warning = ciSeedShortLivedAccessWarning(
    { store: "expo/code-review-sessions", targets: ["expo/expo"] },
    access,
  );
  expect(warning).toContain("expires in 90 minute(s)");
  expect(warning).toContain(
    "ecr setup-auth --ci-store expo/code-review-sessions --ci-target expo/expo",
  );
  expect(warning).not.toContain("`ecr setup-auth`");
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

test("--ci-store selects the CI seed, and --ci-target may repeat", () => {
  expect(parseCiSeedArgs([])).toBeNull();
  expect(parseCiSeedArgs(["--yes"])).toBeNull();
  expect(parseCiSeedArgs(["--ci-store", "expo/code-review-sessions"])).toEqual({
    store: "expo/code-review-sessions",
    targets: [],
  });
  expect(
    parseCiSeedArgs([
      "--yes",
      "--ci-target",
      "expo/expo",
      "--ci-store",
      "expo/code-review-sessions",
      "--ci-target",
      "expo/eas-cli",
      "--ci-target",
      "expo/expo",
    ]),
  ).toEqual({ store: "expo/code-review-sessions", targets: ["expo/expo", "expo/eas-cli"] });
});

test("a CI seed flag with a missing or bad repository is a usage error", () => {
  expect(() => parseCiSeedArgs(["--ci-target", "expo/expo"])).toThrow(/needs --ci-store/);
  expect(() => parseCiSeedArgs(["--ci-store"])).toThrow(/--ci-store needs a repository/);
  expect(() => parseCiSeedArgs(["--ci-store", "--yes"])).toThrow(/--ci-store needs a repository/);
  expect(() => parseCiSeedArgs(["--ci-store", "a/b", "--ci-store", "c/d"])).toThrow(/one time/);
  expect(() => parseCiSeedArgs(["--ci-store", "not-a-repo"])).toThrow(/<owner>\/<repo>/);
  expect(() => parseCiSeedArgs(["--ci-store", "a/b", "--ci-target", "x"])).toThrow(
    /<owner>\/<repo>/,
  );
});

test("an unknown CI seed flag is a usage error", () => {
  expect(() => parseCiSeedArgs(["--ci-targets", "expo/expo"])).toThrow(
    "Unknown argument: --ci-targets",
  );
  expect(() => parseCiSeedArgs(["--ci-store=expo/code-review-sessions"])).toThrow(
    "Unknown argument: --ci-store=expo/code-review-sessions",
  );
  expect(() =>
    parseCiSeedArgs(["--ci-store", "expo/code-review-sessions", "--ci-target=expo/expo"]),
  ).toThrow("Unknown argument: --ci-target=expo/expo");
  expect(() => parseCiSeedArgs(["--yes=1"])).toThrow("Unknown argument: --yes=1");
});

// Stands in for `opencode auth login`: records how it was called, then acts on FAKE_OPENCODE_MODE.
const FAKE_OPENCODE = `#!/bin/sh
{
  echo "argv=$*"
  echo "data=$XDG_DATA_HOME"
  echo "project_config_off=$OPENCODE_DISABLE_PROJECT_CONFIG"
} > "$FAKE_OPENCODE_DIR/call.log"
[ "$FAKE_OPENCODE_MODE" = "fail" ] && exit 3
[ "$FAKE_OPENCODE_MODE" = "nothing" ] && exit 0
mkdir -p "$XDG_DATA_HOME/opencode"
if [ "$FAKE_OPENCODE_MODE" = "norefresh" ]; then
  printf '{"xai":{"type":"oauth","access":"eyJ.SEED.sig","refresh":"","expires":1}}' > "$XDG_DATA_HOME/opencode/auth.json"
else
  printf '{"xai":{"type":"oauth","access":"eyJ.SEED.sig","refresh":"SEED-REFRESH","expires":1}}' > "$XDG_DATA_HOME/opencode/auth.json"
fi
`;

async function withFakeOpencode(
  mode: string,
  body: (cli: string, callLog: () => Promise<Record<string, string>>) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "ecr-fake-opencode-"));
  const cli = path.join(dir, "opencode");
  await writeFile(cli, FAKE_OPENCODE, "utf8");
  await chmod(cli, 0o755);
  const saved = {
    dir: process.env.FAKE_OPENCODE_DIR,
    mode: process.env.FAKE_OPENCODE_MODE,
    xdg: process.env.XDG_DATA_HOME,
  };
  process.env.FAKE_OPENCODE_DIR = dir;
  process.env.FAKE_OPENCODE_MODE = mode;
  try {
    await body(cli, async () =>
      Object.fromEntries(
        (await readFile(path.join(dir, "call.log"), "utf8"))
          .split("\n")
          .filter(Boolean)
          .map((line) => line.split(/=(.*)/s).slice(0, 2) as [string, string]),
      ),
    );
    // The login must not move this process to the temporary store.
    expect(process.env.XDG_DATA_HOME).toBe(saved.xdg);
  } finally {
    for (const [name, value] of [
      ["FAKE_OPENCODE_DIR", saved.dir],
      ["FAKE_OPENCODE_MODE", saved.mode],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
}

test("the CI login runs in a store of its own and deletes that store", async () => {
  await withFakeOpencode("ok", async (cli, callLog) => {
    expect(await superGrokLoginInTemporaryStore(cli)).toEqual({
      access: "eyJ.SEED.sig",
      refresh: "SEED-REFRESH",
    });
    const call = await callLog();
    expect(call.argv).toBe("auth login -p xai -m SuperGrok Subscription");
    expect(call.project_config_off).toBe("1");
    expect(path.basename(call.data!)).toMatch(/^ecr-ci-seed-/);
    await expect(stat(call.data!)).rejects.toThrow();
  });
});

test("a CI login that fails or stores no token pair changes nothing and leaves no store", async () => {
  for (const [mode, message] of [
    ["fail", /exited with 3; nothing was changed/],
    ["nothing", /stored no SuperGrok access and refresh token/],
    ["norefresh", /stored no SuperGrok access and refresh token/],
  ] as const) {
    await withFakeOpencode(mode, async (cli, callLog) => {
      await expect(superGrokLoginInTemporaryStore(cli)).rejects.toThrow(message);
      await expect(stat((await callLog()).data!)).rejects.toThrow();
    });
  }
});

/** Wait until `file` exists and return its contents. */
async function waitForFile(file: string): Promise<string> {
  const started = Date.now();
  while (Date.now() - started < 10_000) {
    try {
      return await readFile(file, "utf8");
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error(`timed out waiting for ${file}`);
}

/**
 * The login child sleeps after writing the refresh token.
 * Signaling its process group is what a terminal interrupt does during spawnSync.
 */
async function expectStoreDeletedOnSignal(signal: NodeJS.Signals): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "ecr-ci-seed-signal-"));
  const cli = path.join(dir, "opencode");
  const dataFile = path.join(dir, "data-home");
  const script = path.join(dir, "parent.ts");
  const setupAuth = fileURLToPath(new URL("../commands/setup-auth.ts", import.meta.url));
  await writeFile(
    cli,
    `#!/bin/sh
mkdir -p "$XDG_DATA_HOME/opencode"
printf '%s\\n' '{"xai":{"type":"oauth","access":"eyJ.SEED.sig","refresh":"SEED-REFRESH"}}' > "$XDG_DATA_HOME/opencode/auth.json"
printf '%s\\n' "$XDG_DATA_HOME" > ${JSON.stringify(dataFile)}
sleep 30
`,
    "utf8",
  );
  await chmod(cli, 0o755);
  await writeFile(
    script,
    `import { superGrokLoginInTemporaryStore } from ${JSON.stringify(setupAuth)};\n` +
      `await superGrokLoginInTemporaryStore(${JSON.stringify(cli)});\n`,
    "utf8",
  );
  const parent = spawn(process.execPath, [script], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  parent.stderr?.on("data", (chunk: Buffer | string) => {
    stderr += String(chunk);
  });
  try {
    const dataHome = (await waitForFile(dataFile)).trim();
    expect(await readFile(path.join(dataHome, "opencode", "auth.json"), "utf8")).toContain(
      "SEED-REFRESH",
    );
    const exited = new Promise<number | null>((resolve) => parent.once("exit", resolve));
    process.kill(-(parent.pid as number), signal);
    const code = await exited;
    expect(code, stderr).not.toBeNull();
    await expect(stat(dataHome)).rejects.toThrow();
  } finally {
    if (parent.pid !== undefined && parent.exitCode === null && !parent.killed) {
      try {
        process.kill(-parent.pid, "SIGKILL");
      } catch {
        // The process group is already gone.
      }
    }
    await rm(dir, { recursive: true, force: true });
  }
}

test("an interrupt during the CI login deletes the temporary store", async () => {
  await expectStoreDeletedOnSignal("SIGINT");
}, 20_000);

test("a hangup during the CI login deletes the temporary store", async () => {
  await expectStoreDeletedOnSignal("SIGHUP");
}, 20_000);
