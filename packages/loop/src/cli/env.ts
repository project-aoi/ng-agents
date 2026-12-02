import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { CLI_ENGINES, type AgentEngine, type CliEngine, type ModelTier } from "@ng/protocol";
import { probeVersion } from "./process";
import type { CliModels } from "./types";

export type AgentBackendSetting = "auto" | AgentEngine;

export const DEFAULT_CLI_BINS: Readonly<Record<CliEngine, string>> = {
  claude: "claude",
  codex: "codex",
  agy: "agy",
  opencode: "opencode",
  cursor: "cursor-agent",
};

/**
 * The local CLI receives its own login environment, with workbench settings and parent session markers removed.
 */
export const CLI_ENV_DROP: readonly (string | RegExp)[] = [
  /^NG_/,
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDECODE",
  "CLAUDE_PID",
  "CLAUDE_EFFORT",
  /^CLAUDE_CODE_(ENTRYPOINT|SESSION_ID|CHILD_SESSION|SESSION_ATTENDED|MESSAGING_.*|EXECPATH|SSE_PORT)$/,
  /^CODEX_(THREAD_ID|SANDBOX.*|SESSION_ID|INTERNAL_.*)$/,
  /^OPENCODE_(CONFIG(?:_CONTENT|_DIR)?|DISABLE_PROJECT_CONFIG|SERVER(?:_.*)?|PASSWORD|PERMISSION|DB)$/,
  /^ANTIGRAVITY_(CONVERSATION_ID|PROJECT_ID|CSRF_TOKEN|LS_ADDRESS|SIDECAR_.*)$/,
  /^CURSOR_(SESSION_ID|TRACE_ID|AGENT_SESSION_ID|CLI_COMPAT|INVOKED_AS)$/,
];

/**
 * The CLI process environment: the kernel's environment (HOME, PATH, locale, the owner's CLI configuration and
 * login) minus CLI_ENV_DROP and `drop`, with `keep` names exempted from dropping and `set` laid on top.
 */
export function cliEnvironment(
  base: Record<string, string | undefined> = process.env,
  opts: { engine?: CliEngine; keep?: readonly string[]; drop?: readonly (string | RegExp)[]; set?: Record<string, string> } = {},
): Record<string, string> {
  const keep = new Set(opts.keep ?? []);
  const rules = [...CLI_ENV_DROP.filter((rule) => !(opts.engine === "opencode" && typeof rule === "string" && rule.startsWith("ANTHROPIC_"))), ...(opts.drop ?? [])];
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (!keep.has(k) && rules.some((r) => (typeof r === "string" ? r === k : r.test(k)))) continue;
    // POSIX treats an empty PATH segment as the current directory. Strip implicit lookups on exec as well as discovery.
    out[k] = opts.engine === "opencode" && k === "PATH" ? (pathEntries(v).join(delimiter) || "/dev/null") : v;
  }
  return { ...out, ...opts.set };
}

const pathEntries = (path: string) => path.split(delimiter).filter(Boolean);

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Executable for a CLI engine. An explicit `bin` wins. OpenCode also checks `~/.opencode/bin` when it is not on
 * `PATH`. Cursor's installer (`https://cursor.com/install`) puts the CLI at `~/.local/bin/agent` (older installs:
 * `cursor-agent`); non-interactive shells often omit that directory from `PATH`. A bare `agent` elsewhere on `PATH`
 * is not assumed to be Cursor.
 */
export function resolveCliBin(
  engine: CliEngine,
  opts: { bin?: string; env?: Record<string, string | undefined> } = {},
): string {
  if (opts.bin) return opts.bin;
  const bin = DEFAULT_CLI_BINS[engine];
  const env = opts.env ?? process.env;
  if (engine === "opencode") {
    if (env["NG_OPENCODE_BIN"]) return env["NG_OPENCODE_BIN"];
    const dirs = pathEntries(env["PATH"] ?? "/usr/bin:/bin");
    if (env["HOME"]) dirs.push(join(env["HOME"], ".opencode", "bin"));
    for (const dir of dirs) {
      const candidate = resolve(dir, bin);
      if (isExecutableFile(candidate)) return candidate;
    }
    return bin;
  }
  if (engine !== "cursor") return bin;
  if (env["NG_CURSOR_BIN"]) return env["NG_CURSOR_BIN"];
  const dirs = pathEntries(env["PATH"] ?? "");
  for (const dir of dirs) {
    const candidate = join(dir, bin);
    if (isExecutableFile(candidate)) return bin;
  }
  const home = env["HOME"]?.trim();
  if (home) {
    for (const name of [bin, "agent"] as const) {
      const localBin = join(home, ".local", "bin", name);
      if (isExecutableFile(localBin)) return localBin;
    }
  }
  return bin;
}

const versionCache = new Map<string, string | null>();
const MIN_OPENCODE = [2, 4, 2] as const;
export const OPENCODE_MIN_VERSION = MIN_OPENCODE.join(".");

function compatibleOpenCode(version: string | null): string | null {
  // Older OpenCode versions can ignore the v2 isolation policies rather than rejecting them.
  const match = version?.match(/^(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) return null;
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
  const [minMajor, minMinor, minPatch] = MIN_OPENCODE;
  return major > minMajor || (major === minMajor && (minor > minMinor || (minor === minMinor && patch >= minPatch))) ? version : null;
}

/** Version of an installed CLI (`<bin> --version`), cached per binary; null when missing, incompatible or not runnable. */
export function detectCli(engine: CliEngine, opts: { bin?: string; env?: Record<string, string | undefined>; refresh?: boolean } = {}): string | null {
  const bin = resolveCliBin(engine, opts);
  const key = `${engine}:${bin}`;
  if (opts.refresh || !versionCache.has(key)) {
    versionCache.set(key, probeVersion(bin, cliEnvironment(opts.env ?? process.env, { engine }), 10_000, { rejectIdeLauncher: engine === "cursor" }));
  }
  const version = versionCache.get(key) ?? null;
  return engine === "opencode" ? compatibleOpenCode(version) : version;
}

export function parseAgentBackend(value: string | undefined): AgentBackendSetting | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const v = value.trim().toLowerCase();
  if (v === "auto" || (CLI_ENGINES as readonly string[]).includes(v)) return v as AgentBackendSetting;
  throw new Error(`NG_AGENT_BACKEND: unknown backend "${value}" (expected auto | ${CLI_ENGINES.join(" | ")})`);
}

export function resolveAgentBackend(
  setting: AgentBackendSetting,
  opts: { env?: Record<string, string | undefined>; bins?: Partial<Record<CliEngine, string>>; detect?: (engine: CliEngine) => boolean },
): AgentEngine | null {
  if (setting !== "auto") return setting;
  const detect = opts.detect ?? ((e: CliEngine) => detectCli(e, { ...(opts.bins?.[e] ? { bin: opts.bins[e] } : {}), ...(opts.env ? { env: opts.env } : {}) }) !== null);
  for (const engine of CLI_ENGINES) if (detect(engine)) return engine;
  return null;
}

export function resolveAgentBackendFromEnv(
  env: Record<string, string | undefined> = process.env,
  opts: { detect?: (engine: CliEngine) => boolean } = {},
): AgentEngine | null {
  const setting = parseAgentBackend(env["NG_AGENT_BACKEND"]) ?? "auto";
  return resolveAgentBackend(setting, { env, bins: cliBinsFromEnv(env), ...(opts.detect ? { detect: opts.detect } : {}) });
}

export function cliBinsFromEnv(env: Record<string, string | undefined> = process.env): Partial<Record<CliEngine, string>> {
  const out: Partial<Record<CliEngine, string>> = {};
  for (const e of CLI_ENGINES) {
    const v = env[`NG_${e.toUpperCase()}_BIN`];
    if (v) out[e] = v;
  }
  return out;
}

/**
 * Per-CLI tier models from `NG_<CLI>_MODEL_STRONG` / `NG_<CLI>_MODEL_FAST` (e.g. `NG_CLAUDE_MODEL_FAST=haiku`). An empty
 * value means the CLI's own default model. Unset tiers keep the adapter defaults.
 */
export function cliModelsFromEnv(engine: CliEngine, env: Record<string, string | undefined> = process.env): CliModels | undefined {
  const out: CliModels = {};
  let any = false;
  for (const tier of ["strong", "fast"] as const satisfies readonly ModelTier[]) {
    const v = env[`NG_${engine.toUpperCase()}_MODEL_${tier.toUpperCase()}`];
    if (v === undefined) continue;
    any = true;
    out[tier] = v.trim();
  }
  return any ? out : undefined;
}
