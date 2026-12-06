// @ref LLP 0007#doctor-and-setup-auth — derives a plan from auth config, then guides local credential acquisition
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";

import { hasConfig, loadReviewConfig } from "../config/load.js";
import type { AuthConfigEntry } from "../config/schema.js";
import { authShapeRefusal, checkOauthTokenShape, jwtExpiryMs } from "../core/auth.js";
import {
  assertSecretsReachable,
  CI_ACCESS_SECRET,
  CI_REFRESH_SECRET,
  ciSecretWrites,
  oauthPairFromStore,
  parseRepoSlug,
  writeSecrets,
} from "../core/ci-secrets.js";
import type { CiSeedRepos, OauthPair } from "../core/ci-secrets.js";
import { claudeSubscriptionActive, resolveClaudeCli } from "../core/claude-code.js";
import { runAtExit } from "../core/exec.js";
import { resolveOpencodeCli } from "../core/opencode.js";
import { errorMessage } from "../core/util.js";

const USAGE = `ecr setup-auth — set up model credentials for local runs

Reads this repo's .expo-code-review/config.jsonc auth entries and walks through
getting each credential:
  • a ChatGPT/Codex subscription (oauth/openai): runs the bundled
    \`opencode auth login\` (interactive; opens your browser), then prints the
    \`export <tokenEnv>=…\` line to add to your shell config. An existing
    OpenCode ChatGPT sign-in is reused instead of re-authenticating.
  • a SuperGrok subscription (oauth/xai): runs the bundled
    \`opencode auth login -p xai -m "SuperGrok Subscription"\` (device code at
    https://accounts.x.ai/oauth2/device), then prints the access-token export.
    The token lasts hours, not days, and a review cannot renew it. A stored or
    exported token is reused only while a review takes it without a warning.
    The refresh token stays in OpenCode's store.
  • a Claude Max/Team subscription (any anthropic/… model): reuses an active
    \`claude\` login when present, or runs \`claude setup-token\` (interactive;
    opens your browser) and prints the \`export <tokenEnv>=…\` line for
    CI/headless runs.
  • an API key (api-key entries): prints where to create the key, the exact
    permissions it needs, and the export line to fill in. Meta Model API
    (\`meta/muse-spark-…\`) uses META_API_KEY from the Meta AI developer portal.
    xAI API keys come from https://console.x.ai (XAI_API_KEY).

Without a repo config, it offers the recommended ChatGPT/Codex subscription flow
with the default env name.

Options:
  --yes   Skip confirmation prompts (still interactive during the login itself).

CI seed for a SuperGrok subscription:
  ecr setup-auth --ci-store <owner/repo> [--ci-target <owner/repo>]… [--yes]

  A SuperGrok access token lasts hours, so CI needs a scheduled workflow that
  refreshes it. This mode starts that chain. It signs in to SuperGrok in a
  temporary store, only for CI, and writes the tokens to GitHub Actions secrets
  with \`gh\`. It prints no token and does nothing else.
    --ci-store    The repo that runs the refresh workflow. It gets
                  XAI_OAUTH_REFRESH_TOKEN and XAI_OAUTH_ACCESS_TOKEN.
    --ci-target   A repo that runs reviews. It gets XAI_OAUTH_ACCESS_TOKEN.
                  Repeat it for more repos.
  Do not reuse your own OpenCode sign-in for CI: a refresh token is replaced
  when it is used. Run this mode again when the workflow reports a lost or
  refused refresh token.
`;

/** What setup-auth must do for a given auth config. Pure, so it's testable. */
export interface SetupPlan {
  /** oauth/openai entry — satisfiable by an `opencode auth login` ChatGPT sign-in. */
  chatgptLogin?: { tokenEnv: string };
  /** oauth/xai entry — satisfiable by OpenCode's SuperGrok device login. */
  grokLogin?: { tokenEnv: string };
  /** anthropic model/entry — satisfiable by a `claude setup-token` subscription login. */
  claudeLogin?: { tokenEnv: string };
  /** api-key entries — a human must mint these; we print instructions. */
  manualKeys: Array<{ provider: string; tokenEnv: string; upstream?: string }>;
  /** oauth entries for providers we have no automated flow for. */
  unsupported: AuthConfigEntry[];
  /**
   * Entries a review refuses as written.
   * Printed as the error. Never an export line or a success checkmark.
   */
  refused: string[];
}

export function planFromAuth(auth: AuthConfigEntry[], models: string[] = []): SetupPlan {
  const plan: SetupPlan = { manualKeys: [], unsupported: [], refused: [] };
  // anthropic is always served by the Claude Code CLI — a `claude setup-token`
  // subscription login covers it. Trigger on either an explicit anthropic auth
  // entry OR any anthropic/… model in the roster (an entry is entirely optional).
  const anthropicEntry = auth.find((entry) => entry.provider === "anthropic");
  // A refused anthropic entry must not lend its tokenEnv to the Claude export.
  const anthropicRefusal = anthropicEntry ? authShapeRefusal(anthropicEntry) : null;
  if (anthropicRefusal) {
    plan.refused.push(anthropicRefusal);
  }
  const usesAnthropicModel = models.some(
    (model) => model === "anthropic" || model.startsWith("anthropic/"),
  );
  if ((anthropicEntry && !anthropicRefusal) || usesAnthropicModel) {
    plan.claudeLogin = {
      tokenEnv:
        anthropicEntry && !anthropicRefusal
          ? (anthropicEntry.tokenEnv ?? "CLAUDE_CODE_OAUTH_TOKEN")
          : "CLAUDE_CODE_OAUTH_TOKEN",
    };
  }
  for (const entry of auth) {
    if (entry.provider === "anthropic") {
      continue; // handled above (claude engine); mode is irrelevant here.
    }
    // An export line cannot repair a config the review refuses.
    const refusal = authShapeRefusal(entry);
    if (refusal) {
      plan.refused.push(refusal);
      continue;
    }
    if (entry.mode === "oauth" && entry.provider === "openai" && entry.tokenEnv) {
      plan.chatgptLogin = { tokenEnv: entry.tokenEnv };
    } else if (entry.mode === "oauth" && entry.provider === "xai" && entry.tokenEnv) {
      plan.grokLogin = { tokenEnv: entry.tokenEnv };
    } else if (entry.mode === "api-key" && entry.tokenEnv) {
      plan.manualKeys.push({
        provider: entry.provider,
        tokenEnv: entry.tokenEnv,
        upstream: entry.upstream,
      });
    } else if (entry.mode === "oauth") {
      plan.unsupported.push(entry);
    }
    // api-key without tokenEnv relies on OpenCode's own login — nothing to set up.
  }
  return plan;
}

/** Where OpenCode's own (non-isolated) auth.json lives. */
export function opencodeAuthJsonPath(env: NodeJS.ProcessEnv = process.env): string {
  const dataHome = env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(dataHome, "opencode", "auth.json");
}

/** Bundled OpenCode login for a SuperGrok subscription. Device code, not a menu. */
export const SUPERGROK_LOGIN_ARGS = [
  "auth",
  "login",
  "-p",
  "xai",
  "-m",
  "SuperGrok Subscription",
] as const;

/**
 * Env for the interactive OpenCode logins.
 * OpenCode loads `opencode.json` and `.opencode/` from the cwd and from every parent directory.
 * The login cwd is the temp dir, which is the shared `/tmp` on Linux, so project config stays off.
 */
export function opencodeLoginEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, OPENCODE_DISABLE_PROJECT_CONFIG: "1" };
}

/**
 * The CI seed arguments, or null for the normal flow.
 * `--ci-store` selects the mode, so `--ci-target` without it is a mistake.
 * Any other `--` flag is a usage error, including `--ci-store=<repo>`.
 * A typo must not fall through to the local login or seed only some of the repos.
 */
export function parseCiSeedArgs(argv: string[]): CiSeedRepos | null {
  let store: string | undefined;
  const targets: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index] ?? "";
    if (
      flag.startsWith("--") &&
      flag !== "--ci-store" &&
      flag !== "--ci-target" &&
      flag !== "--yes" &&
      flag !== "--help"
    ) {
      throw new Error(`Unknown argument: ${flag}`);
    }
    if (flag !== "--ci-store" && flag !== "--ci-target") {
      continue;
    }
    const value = argv[++index];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`${flag} needs a repository in <owner>/<repo> form.`);
    }
    if (flag === "--ci-target") {
      targets.push(parseRepoSlug(value));
    } else if (store !== undefined) {
      throw new Error("--ci-store can be given one time only.");
    } else {
      store = parseRepoSlug(value);
    }
  }
  if (store === undefined) {
    if (targets.length > 0) {
      throw new Error("--ci-target needs --ci-store, the repo that holds the refresh token.");
    }
    return null;
  }
  return { store, targets: [...new Set(targets)] };
}

// @ref LLP 0007#doctor-and-setup-auth [implements] — the CI seed is the one flow where a refresh token leaves an OpenCode store: from a store made for this call, to a GitHub secret
/**
 * Run the SuperGrok device login in a store that exists only for this call, and return both tokens.
 * CI needs a login of its own.
 * xAI can replace a refresh token when it is used, so one shared with a laptop would break either side.
 */
export async function superGrokLoginInTemporaryStore(opencodeCli: string): Promise<OauthPair> {
  const dataHome = await mkdtemp(path.join(os.tmpdir(), "ecr-ci-seed-"));
  // The directory holds the refresh token, and a signal skips the finally block.
  // A closed terminal ends the login the same way, so the hangup runs the delete too.
  const forget = runAtExit(() => rmSync(dataHome, { recursive: true, force: true }), {
    hangup: true,
  });
  try {
    const result = spawnSync(opencodeCli, [...SUPERGROK_LOGIN_ARGS], {
      stdio: "inherit",
      cwd: os.tmpdir(),
      env: { ...opencodeLoginEnv(), XDG_DATA_HOME: dataHome },
    });
    if (result.status !== 0) {
      throw new Error(
        `\`opencode auth login\` exited with ${result.status ?? "a signal"}; nothing was changed.`,
      );
    }
    let parsed: Parameters<typeof oauthPairFromStore>[0] = {};
    try {
      parsed = JSON.parse(
        await readFile(opencodeAuthJsonPath({ XDG_DATA_HOME: dataHome }), "utf8"),
      ) as typeof parsed;
    } catch {
      // No store file means the login saved nothing. The check below reports it.
    }
    const pair = oauthPairFromStore(parsed, "xai");
    if (!pair) {
      throw new Error(
        "The login finished but stored no SuperGrok access and refresh token; nothing was changed.",
      );
    }
    return pair;
  } finally {
    await rm(dataHome, { recursive: true, force: true });
    forget();
  }
}

export interface StoredOauthAccess {
  token: string;
  expiresMs: number;
}

// @ref LLP 0007#doctor-and-setup-auth [constrained-by] — refresh tokens are single-use; they never leave OpenCode's store
/**
 * The live ACCESS token for one provider in OpenCode's auth.json.
 * `refresh` is ignored: refresh tokens are SINGLE-USE, and OpenCode is their
 * sole consumer.
 * A copy in a shell config or CI secret dies on the next rotation.
 * An expired or non-JWT access token is treated as absent.
 */
export function accessTokenFromStore(
  parsed: Record<string, { type?: string; access?: string; refresh?: string } | undefined>,
  provider: string,
  now = Date.now(),
): StoredOauthAccess | null {
  const entry = parsed[provider];
  if (entry?.type !== "oauth" || !entry.access) {
    return null;
  }
  const expiresMs = jwtExpiryMs(entry.access) ?? 0;
  return expiresMs > now ? { token: entry.access, expiresMs } : null;
}

async function readStoredAccessToken(provider: string): Promise<StoredOauthAccess | null> {
  try {
    const raw = await readFile(opencodeAuthJsonPath(), "utf8");
    const parsed = JSON.parse(raw) as Record<
      string,
      { type?: string; access?: string; refresh?: string } | undefined
    >;
    return accessTokenFromStore(parsed, provider);
  } catch {
    return null;
  }
}

/**
 * What a review would say about this SuperGrok access token: an error, an expiry warning, or null.
 * The review names `ecr setup-auth` as the fix for both, so either one means a new sign-in.
 */
export function superGrokTokenComplaint(token: string, tokenEnv: string): string | null {
  const shape = checkOauthTokenShape("xai", token, tokenEnv);
  return shape.ok ? (shape.warning ?? null) : shape.detail;
}

/**
 * Why a finished SuperGrok login must not be exported.
 * Null when the stored access token is one a review will take with no warning.
 */
export function superGrokLoginExportError(
  stored: StoredOauthAccess | null,
  tokenEnv: string,
): string | null {
  if (!stored) {
    return (
      "The login finished but no live SuperGrok access token was stored. " +
      "Re-run `ecr setup-auth` to try again."
    );
  }
  const complaint = superGrokTokenComplaint(stored.token, tokenEnv);
  if (!complaint) {
    return null;
  }
  return (
    `The login finished, but the stored access token is one a review would not accept. ` +
    `${complaint} Nothing was exported.`
  );
}

export function remainingLabel(expiresMs: number, now = Date.now()): string {
  const remaining = expiresMs - now;
  if (remaining >= 86_400_000) {
    return `${Math.max(1, Math.round(remaining / 86_400_000))} more day(s)`;
  }
  if (remaining >= 3_600_000) {
    return `${Math.max(1, Math.round(remaining / 3_600_000))} more hour(s)`;
  }
  return `${Math.max(1, Math.round(remaining / 60_000))} more minute(s)`;
}

async function confirm(question: string, skip: boolean): Promise<boolean> {
  if (skip) {
    return true;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = (await rl.question(`${question} [Y/n] `)).trim().toLowerCase();
    return answer === "" || answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

// @ref LLP 0007#doctor-and-setup-auth [constrained-by] — shell metacharacters in tokens never expand
/** The line to paste into a shell config. Single-quoted, so the shell expands nothing in the value. */
export function exportLine(tokenEnv: string, value: string): string {
  return `export ${tokenEnv}='${value.replace(/'/g, "'\\''")}'`;
}

/** The command that signs in again and writes the same CI secrets. */
function ciSeedCommand(repos: CiSeedRepos): string {
  const targets = repos.targets.map((target) => ` --ci-target ${target}`).join("");
  return `ecr setup-auth --ci-store ${repos.store}${targets}`;
}

/**
 * What to tell the operator when the CI login's access token cannot be saved.
 * The local setup-auth text points at an export line and the developer's OpenCode store.
 * This mode already deleted the temporary store, so that text names the wrong fix.
 */
export function ciSeedRejectedAccessError(repos: CiSeedRepos): string {
  return (
    "The login returned an access token that a review would refuse. " +
    "Nothing was written. The temporary login was discarded. " +
    `Re-run \`${ciSeedCommand(repos)}\`.`
  );
}

/**
 * Warning after a CI seed saved an access token a review would still flag.
 * The shared shape warning names local setup-auth, which does not replace these secrets.
 */
export function ciSeedShortLivedAccessWarning(
  repos: CiSeedRepos,
  access: string,
  now = Date.now(),
): string {
  const expires = jwtExpiryMs(access);
  const when =
    expires === null
      ? "soon"
      : `in ${Math.max(1, Math.round((expires - now) / 60_000))} minute(s)`;
  return (
    `${CI_ACCESS_SECRET}'s SuperGrok access token expires ${when}. ` +
    "A pass that is still running then fails, because the review cannot renew the token. " +
    `Re-run \`${ciSeedCommand(repos)}\` for a longer one.`
  );
}

async function runCiSeed(
  repos: CiSeedRepos,
  yes: boolean,
  err: (line?: string) => boolean,
): Promise<void> {
  const accessRepos = [...new Set([repos.store, ...repos.targets])];
  err("This signs in to SuperGrok for CI only and overwrites these GitHub Actions secrets:");
  err(`  ${CI_REFRESH_SECRET} in ${repos.store}`);
  err(`  ${CI_ACCESS_SECRET} in ${accessRepos.join(", ")}`);
  err("The login goes into a temporary store, not into your own OpenCode sign-in.");
  if (!(await confirm("Continue?", yes))) {
    err("Skipped the CI seed. Nothing was changed.");
    return;
  }
  await assertSecretsReachable(accessRepos);
  const opencodeCli = await resolveOpencodeCli();
  if (!opencodeCli) {
    throw new Error(
      "The `opencode` CLI is not available (install `opencode-ai`, or add " +
        "node_modules/.bin to PATH); nothing was changed.",
    );
  }
  err("The login prints a URL and a device code. Open the URL and enter the code.");
  const pair = await superGrokLoginInTemporaryStore(opencodeCli);
  // A token that a review would refuse must not reach a secret.
  // A warning does not block the seed: a shorter lifetime from xAI is still the token CI gets.
  // The shared warning names local setup-auth, which does not replace these secrets.
  const shape = checkOauthTokenShape("xai", pair.access, CI_ACCESS_SECRET);
  if (!shape.ok) {
    throw new Error(ciSeedRejectedAccessError(repos));
  }
  await writeSecrets(ciSecretWrites(pair, repos));
  err("");
  err(`✓ Wrote ${CI_REFRESH_SECRET} to ${repos.store}.`);
  err(`✓ Wrote ${CI_ACCESS_SECRET} to ${accessRepos.join(", ")}.`);
  const expiresMs = jwtExpiryMs(pair.access);
  if (expiresMs !== null) {
    err(`The access token is valid for ${remainingLabel(expiresMs)}.`);
  }
  if (shape.warning) {
    err(`Warning: ${ciSeedShortLivedAccessWarning(repos, pair.access)}`);
  }
  err(`Next: start the refresh workflow in ${repos.store} one time by hand to prove the chain.`);
}

export async function setupAuthCommand(argv: string[] = []): Promise<void> {
  if (argv.includes("-h") || argv.includes("--help")) {
    process.stdout.write(USAGE);
    return;
  }
  const yes = argv.includes("--yes");
  const out = (line = ""): boolean => process.stdout.write(`${line}\n`);
  const err = (line = ""): boolean => process.stderr.write(`${line}\n`);

  let ciSeed: CiSeedRepos | null;
  try {
    ciSeed = parseCiSeedArgs(argv);
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }

  try {
    if (ciSeed) {
      await runCiSeed(ciSeed, yes, err);
      return;
    }
    // Plan from the repo config when there is one; otherwise offer the
    // recommended subscription flow with the default env name.
    let plan: SetupPlan;
    if (hasConfig(process.cwd())) {
      const config = await loadReviewConfig(process.cwd());
      plan = planFromAuth(config.auth, [
        ...config.agents.map((agent) => agent.model),
        config.coordinator.model,
      ]);
    } else {
      err("No .expo-code-review config here — setting up the default ChatGPT/Codex flow.");
      plan = planFromAuth([
        { provider: "openai", mode: "oauth", tokenEnv: "CODEX_OAUTH_ACCESS_TOKEN" },
      ]);
    }

    // A refused-only plan still has an error to print. This return would exit 0.
    if (
      !plan.chatgptLogin &&
      !plan.claudeLogin &&
      !plan.grokLogin &&
      plan.manualKeys.length === 0 &&
      plan.unsupported.length === 0 &&
      plan.refused.length === 0
    ) {
      out(
        "This repo's auth config needs no local credential setup (OpenCode's own login covers it).",
      );
      return;
    }

    const exports: string[] = [];

    if (plan.claudeLogin) {
      const { tokenEnv } = plan.claudeLogin;
      if (process.env[tokenEnv]) {
        err(`✓ ${tokenEnv} is already set in this shell — skipping the Claude subscription login.`);
      } else {
        // Resolve to a trusted absolute path (refusing an in-tree binary), never a
        // bare `claude`: setup-auth may run inside a cloned untrusted repo, so a
        // PR-committed shim must not be the `claude` we probe or hand the terminal to.
        const claudeCliPath = await resolveClaudeCli();
        // A live local `claude` login already covers interactive runs — only CI or
        // a headless box needs the token in an env var.
        const loggedIn = await claudeSubscriptionActive({ cliPath: claudeCliPath ?? undefined });
        if (loggedIn) {
          err(
            "✓ A Claude Max/Team subscription login is active locally — `ecr review` works now. " +
              `You only need ${tokenEnv} for CI/headless runs.`,
          );
        }
        err("`claude setup-token` mints a 1-year subscription token (opens your browser).");
        if (!(await confirm("Run it now?", yes))) {
          err("Skipped `claude setup-token`.");
        } else if (!claudeCliPath) {
          throw new Error(
            "The `claude` CLI is not installed on this host (npm i -g " +
              "@anthropic-ai/claude-code); nothing was changed.",
          );
        } else {
          const result = spawnSync(claudeCliPath, ["setup-token"], {
            stdio: "inherit",
            cwd: os.tmpdir(),
          });
          if (result.status !== 0) {
            throw new Error(
              `\`claude setup-token\` exited with ${result.status ?? "a signal"}; nothing was changed.`,
            );
          }
          // setup-token prints the token to the terminal and persists it nowhere we
          // can read back, so the user pastes it into the export line themselves.
          err(
            `Copy the token \`claude setup-token\` just printed and paste it in place of the ` +
              `placeholder below.`,
          );
          exports.push(exportLine(tokenEnv, "<paste the token setup-token printed>"));
        }
      }
    }

    if (plan.chatgptLogin) {
      const { tokenEnv } = plan.chatgptLogin;
      if (process.env[tokenEnv]) {
        err(`✓ ${tokenEnv} is already set in this shell — skipping the ChatGPT sign-in.`);
      } else {
        let stored = await readStoredAccessToken("openai");
        if (stored) {
          err(
            `Found a live ChatGPT sign-in in OpenCode (access token valid ` +
              `${Math.max(1, Math.round((stored.expiresMs - Date.now()) / 86_400_000))} more day(s)).`,
          );
          if (!(await confirm(`Use it for ${tokenEnv}?`, yes))) {
            stored = null;
          }
        }
        if (!stored) {
          err("This will run the bundled `opencode auth login` (interactive).");
          err("When it prompts:");
          err("  1. select the provider:  OpenAI");
          err("  2. select the method:    Sign in with ChatGPT  (Codex subscription)");
          err("  3. your browser opens — sign in and authorize.");
          if (!(await confirm("Run it now?", yes))) {
            err("Skipped the ChatGPT sign-in.");
          } else {
            // Resolve to a trusted absolute path (our bundled shim, else PATH with an
            // in-tree refusal), never a bare `opencode`: setup-auth may run inside a
            // cloned untrusted repo, so a PR-committed shim must not be the CLI we hand
            // the terminal to. Run from tmpdir(), never the (possibly untrusted) cwd —
            // the login writes to OpenCode's global auth store, not the working dir.
            const opencodeCli = await resolveOpencodeCli();
            if (!opencodeCli) {
              throw new Error(
                "The `opencode` CLI is not available (install `opencode-ai`, or add " +
                  "node_modules/.bin to PATH); nothing was changed.",
              );
            }
            const result = spawnSync(opencodeCli, ["auth", "login"], {
              stdio: "inherit",
              cwd: os.tmpdir(),
              env: opencodeLoginEnv(),
            });
            if (result.status !== 0) {
              throw new Error(
                `\`opencode auth login\` exited with ${result.status ?? "a signal"}; nothing was changed.`,
              );
            }
            stored = await readStoredAccessToken("openai");
            if (!stored) {
              throw new Error(
                "The login finished but no live ChatGPT sign-in was stored — did you select " +
                  'OpenAI → "Sign in with ChatGPT"? Re-run `ecr setup-auth` to try again.',
              );
            }
          }
        }
        if (stored) {
          // The ACCESS token: a plain bearer, valid for days, no rotation involved.
          // (The refresh token stays in OpenCode's store — it is single-use, and
          // copying it anywhere kills it on the next rotation.)
          exports.push(exportLine(tokenEnv, stored.token));
          err(
            `Note: this access token expires in ~${Math.max(1, Math.round((stored.expiresMs - Date.now()) / 86_400_000))} day(s); ` +
              `re-run \`ecr setup-auth\` then to refresh it (your OpenCode sign-in stays valid).`,
          );
        }
      }
    }

    if (plan.grokLogin) {
      const { tokenEnv } = plan.grokLogin;
      const current = process.env[tokenEnv];
      const complaint = current ? superGrokTokenComplaint(current, tokenEnv) : null;
      if (current && !complaint) {
        err(`✓ ${tokenEnv} is already set in this shell — skipping the SuperGrok sign-in.`);
      } else {
        if (complaint) {
          err(`${tokenEnv} is set in this shell, but it needs a new token:`);
          err(`  ${complaint}`);
        }
        // @ref LLP 0007#doctor-and-setup-auth [implements] — SuperGrok login is the pinned OpenCode device flow; only the access token is exported, and only one a review takes without complaint
        let stored = await readStoredAccessToken("xai");
        if (stored && superGrokTokenComplaint(stored.token, tokenEnv)) {
          stored = null;
        }
        if (stored) {
          err(
            `Found a live SuperGrok sign-in in OpenCode (access token valid ` +
              `${remainingLabel(stored.expiresMs)}).`,
          );
          if (!(await confirm(`Use it for ${tokenEnv}?`, yes))) {
            stored = null;
          }
        }
        if (!stored) {
          err("This will run the bundled `opencode auth login` for SuperGrok (interactive).");
          err("It prints a device code.");
          err("Open https://accounts.x.ai/oauth2/device and enter that code.");
          if (!(await confirm("Run it now?", yes))) {
            err("Skipped the SuperGrok sign-in.");
          } else {
            const opencodeCli = await resolveOpencodeCli();
            if (!opencodeCli) {
              throw new Error(
                "The `opencode` CLI is not available (install `opencode-ai`, or add " +
                  "node_modules/.bin to PATH); nothing was changed.",
              );
            }
            const result = spawnSync(opencodeCli, [...SUPERGROK_LOGIN_ARGS], {
              stdio: "inherit",
              cwd: os.tmpdir(),
              env: opencodeLoginEnv(),
            });
            if (result.status !== 0) {
              throw new Error(
                `\`opencode auth login\` exited with ${result.status ?? "a signal"}; nothing was changed.`,
              );
            }
            stored = await readStoredAccessToken("xai");
            const exportError = superGrokLoginExportError(stored, tokenEnv);
            if (exportError) {
              throw new Error(exportError);
            }
          }
        }
        if (stored) {
          // Access token only. refresh stays in OpenCode's store.
          exports.push(exportLine(tokenEnv, stored.token));
          err(
            `Note: this access token is valid for ${remainingLabel(stored.expiresMs)}, ` +
              `and a review cannot renew it. Re-run \`ecr setup-auth\` for a new one; ` +
              `it signs in again and replaces this export line.`,
          );
        }
      }
    }

    for (const key of plan.manualKeys) {
      if (process.env[key.tokenEnv]) {
        err(`✓ ${key.tokenEnv} is already set in this shell — skipping.`);
        continue;
      }
      const upstream = key.upstream ?? key.provider;
      err("");
      err(`${key.tokenEnv} (${key.provider}) is an API key — create it by hand:`);
      if (upstream === "openai") {
        err("  https://platform.openai.com/api-keys — in a dedicated project (set a");
        err("  monthly budget), as a RESTRICTED key with exactly two permissions, both");
        err("  under Model capabilities: Responses → Request, Chat completions → Request.");
        err("  Everything else (including List models) stays None.");
      } else if (upstream === "anthropic") {
        err("  https://console.anthropic.com/settings/keys — a workspace-scoped key");
        err("  with a spend limit is all the reviewer needs.");
      } else if (upstream === "meta") {
        // @ref LLP 0007#doctor-and-setup-auth [implements] — Meta uses a manual API key
        err("  https://developer.meta.com/ai/ — create a Model API key with access to");
        err("  Muse Spark, then store it as a dedicated review secret.");
      } else if (upstream === "xai") {
        // @ref LLP 0007#doctor-and-setup-auth [implements] — xAI API keys stay manual; the SuperGrok login is oauth only
        err("  https://console.x.ai — create an API key and store it as XAI_API_KEY.");
        err('  A SuperGrok subscription uses auth.mode "oauth" instead of this key.');
      } else {
        err(`  mint a key for the "${upstream}" provider.`);
      }
      exports.push(exportLine(key.tokenEnv, "<paste the key here>"));
    }

    for (const entry of plan.unsupported) {
      err("");
      err(
        `auth for "${entry.provider}" is mode "oauth", which has no automated setup flow here` +
          `. Set ${entry.tokenEnv ?? "its token env"} manually.`,
      );
    }

    for (const detail of plan.refused) {
      err("");
      err(detail);
    }

    if (exports.length > 0) {
      const rc = process.env.SHELL?.includes("zsh") ? "~/.zshrc" : "your shell config";
      err("");
      err(`Add ${exports.length === 1 ? "this line" : "these lines"} to ${rc}:`);
      out("");
      for (const line of exports) {
        out(`    ${line}`);
      }
      out("");
      err(`Then restart your shell (or \`source ${rc}\`) and run \`ecr doctor\` to verify.`);
    } else if (plan.refused.length === 0) {
      err("");
      err("Nothing to add — run `ecr doctor` to verify your setup.");
    }
    if (plan.refused.length > 0) {
      process.exitCode = 1;
    }
  } catch (error) {
    err(`setup-auth failed: ${errorMessage(error)}`);
    process.exitCode = 1;
  }
}
