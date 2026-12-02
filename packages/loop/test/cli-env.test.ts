import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { AgentLoop, PromptSnapshot, RunOutcome, RunPorts } from "@ng/protocol";
import {
  cliEnvironment,
  cliModelsFromEnv,
  createRoutingLoop,
  detectCli,
  isIdeDesktopVersionOutput,
  parseAgentBackend,
  resolveAgentBackendFromEnv,
  resolveCliBin,
} from "../src";
import { createFakeRun, installFakeCli } from "../src/testing";

const dir = mkdtempSync(join(tmpdir(), "ngcli-env-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("CLI environment", () => {
  it("keeps the owner's CLI login and config, drops workbench settings, API keys and parent-agent session markers", () => {
    const env = cliEnvironment({
      HOME: "/home/u",
      PATH: "/usr/bin",
      CLAUDE_CONFIG_DIR: "/home/u/.claude-alt",
      CODEX_HOME: "/home/u/.codex",
      NG_DESK_HOST: "0.0.0.0",
      NG_DESK_DATA_DIR: "/home/u/.ng-desk",
      NG_AGENT_BACKEND: "claude",
      ANTHROPIC_API_KEY: "sk-ant",
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: "abc",
      CLAUDE_CODE_MESSAGING_TOKEN: "t",
      CURSOR_CONFIG_DIR: "/home/u/.cursor",
      CURSOR_API_KEY: "cur-key",
      CURSOR_SESSION_ID: "cur-sess",
      CURSOR_TRACE_ID: "cur-trace",
      CURSOR_CLI_COMPAT: "1",
      UNDEFINED: undefined,
    });
    expect(env).toEqual({
      HOME: "/home/u",
      PATH: "/usr/bin",
      CLAUDE_CONFIG_DIR: "/home/u/.claude-alt",
      CODEX_HOME: "/home/u/.codex",
      CURSOR_CONFIG_DIR: "/home/u/.cursor",
      CURSOR_API_KEY: "cur-key",
    });
    expect(cliEnvironment({ ANTHROPIC_API_KEY: "k", NG_DESK_DATA_DIR: "/d" }, { keep: ["ANTHROPIC_API_KEY"], set: { A: "1" } })).toEqual({ ANTHROPIC_API_KEY: "k", A: "1" });
    expect(cliEnvironment({ GITHUB_TOKEN: "g" }, { drop: [/TOKEN$/] })).toEqual({});
  });
});

describe("agent backend resolution", () => {
  const none = () => false;
  it("reads NG_AGENT_BACKEND", () => {
    expect(resolveAgentBackendFromEnv({ NG_AGENT_BACKEND: "codex" }, { detect: none })).toBe("codex");
    expect(() => parseAgentBackend("gpt")).toThrow(/unknown backend/);
  });

  it("selects the first installed CLI", () => {
    expect(resolveAgentBackendFromEnv({}, { detect: (e) => e !== "claude" })).toBe("codex");
    expect(resolveAgentBackendFromEnv({ NG_AGENT_BACKEND: "auto" }, { detect: (e) => e === "agy" })).toBe("agy");
    expect(resolveAgentBackendFromEnv({}, { detect: none })).toBeNull();
  });

  it("detects an installed CLI by running --version; per-CLI tier models from the environment", () => {
    const fake = installFakeCli(dir, "codex");
    expect(detectCli("codex", { bin: fake.bin, refresh: true })).toBe("9.9.9");
    expect(detectCli("agy", { bin: join(dir, "missing-agy"), refresh: true })).toBeNull();
    expect(
      resolveAgentBackendFromEnv({
        NG_CLAUDE_BIN: join(dir, "missing"),
        NG_CODEX_BIN: fake.bin,
        NG_AGY_BIN: join(dir, "missing"),
        NG_CURSOR_BIN: join(dir, "missing"),
      }),
    ).toBe("codex");
    expect(cliModelsFromEnv("claude", { NG_CLAUDE_MODEL_FAST: "haiku", NG_CLAUDE_MODEL_STRONG: "" })).toEqual({ fast: "haiku", strong: "" });
    expect(cliModelsFromEnv("cursor", { NG_CURSOR_MODEL_STRONG: "composer-2.5" })).toEqual({ strong: "composer-2.5" });
    expect(cliModelsFromEnv("agy", {})).toBeUndefined();
  });

  it("distinguishes the headless cursor-agent CLI from Cursor's Electron IDE window launcher and resolves ~/.local/bin/cursor-agent", () => {
    const ideWrapper = join(dir, "cursor-ide-launcher");
    writeFileSync(
      ideWrapper,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  printf "3.32.4\\n0925c4b8226c56947c43f0b555fb98e187a7e020\\narm64\\n"\n  exit 0\nfi\nexit 99\n`,
    );
    chmodSync(ideWrapper, 0o755);
    expect(isIdeDesktopVersionOutput("3.32.4\n0925c4b8226c56947c43f0b555fb98e187a7e020\narm64\n")).toBe(true);
    expect(isIdeDesktopVersionOutput("2026.11.20-ab12cd3\n")).toBe(false);
    expect(detectCli("cursor", { bin: ideWrapper, refresh: true })).toBeNull();

    const homeDir = join(dir, "cursor-home");
    const localBin = join(homeDir, ".local", "bin");
    mkdirSync(localBin, { recursive: true });
    const agentBin = join(localBin, "cursor-agent");
    writeFileSync(agentBin, '#!/bin/sh\nprintf "2026.11.20-ab12cd3\\n"\n');
    chmodSync(agentBin, 0o755);

    const isolatedEnv = { HOME: homeDir, PATH: "/usr/bin:/bin" };
    expect(resolveCliBin("cursor", { env: isolatedEnv })).toBe(agentBin);
    expect(detectCli("cursor", { env: isolatedEnv, refresh: true })).toBe("2026.11.20-ab12cd3");
    expect(resolveCliBin("cursor", { env: { HOME: join(dir, "empty-home"), PATH: "/usr/bin:/bin" } })).toBe("cursor-agent");

    const renamedHome = join(dir, "agent-home");
    const renamedBin = join(renamedHome, ".local", "bin");
    mkdirSync(renamedBin, { recursive: true });
    const renamed = join(renamedBin, "agent");
    writeFileSync(renamed, '#!/bin/sh\nprintf "2026.11.21-cd34ef5\\n"\n');
    chmodSync(renamed, 0o755);
    expect(resolveCliBin("cursor", { env: { HOME: renamedHome, PATH: "/usr/bin:/bin" } })).toBe(renamed);
  });
});

describe("routing loop", () => {
  function stub(name: string, seen: string[]): AgentLoop {
    return {
      async run(snapshot: PromptSnapshot): Promise<RunOutcome> {
        seen.push(`${name}:${snapshot.cellId}`);
        return "completed";
      },
    };
  }

  it("routes code locally and creates each CLI loop once", async () => {
    const seen: string[] = [];
    const created: string[] = [];
    const routing = createRoutingLoop({
      local: stub("local", seen),
      defaultEngine: "claude",
      cliLoop: (e) => {
        created.push(e);
        return stub(e, seen);
      },
    });
    const go = async (cellId: string, processor: PromptSnapshot["spec"]["processor"], ports?: RunPorts) => {
      const r = createFakeRun({ cellId, spec: { processor } });
      return routing.run(r.snapshot, ports ?? r.ports, r.controller.signal);
    };
    await go("a", { kind: "llm" });
    await go("c", { kind: "code", entry: "join" });
    await go("d", { kind: "llm", engine: "agy" });
    await go("e", { kind: "llm" });
    expect(seen).toEqual(["claude:a", "local:c", "agy:d", "claude:e"]);
    expect(created).toEqual(["claude", "agy"]);
    expect(routing.engineFor({ kind: "llm", engine: "codex" })).toBe("codex");
  });


});

it("prefers explicit OpenCode binaries, then PATH, then an executable in the installer's home directory", () => {
  const home = join(dir, "open-home");
  const native = installFakeCli(join(home, ".opencode", "bin"), "opencode");
  const onPath = installFakeCli(join(dir, "open-path"), "opencode");
  const env = { HOME: home, PATH: onPath.dir };
  expect(resolveCliBin("opencode", { env })).toBe(onPath.bin);
  expect(resolveCliBin("opencode", { env: { ...env, PATH: "/usr/bin:/bin" } })).toBe(native.bin);
  expect(resolveCliBin("opencode", { env: { ...env, PATH: ":" } })).toBe(native.bin);
  expect(cliEnvironment({ PATH: `:${onPath.dir}:` }, { engine: "opencode" }).PATH).toBe(onPath.dir);
  expect(resolveCliBin("opencode", { env: { ...env, NG_OPENCODE_BIN: "/override" } })).toBe("/override");
  expect(resolveCliBin("opencode", { bin: "/programmatic", env: { ...env, NG_OPENCODE_BIN: "/override" } })).toBe("/programmatic");
  expect(detectCli("opencode", { env })).toBe("9.9.9");
  expect(resolveAgentBackendFromEnv({ ...env, NG_AGENT_BACKEND: "auto" })).toBe("opencode");
  expect(cliModelsFromEnv("opencode", { NG_OPENCODE_MODEL_FAST: "opencode/flash" })).toEqual({ fast: "opencode/flash" });
  expect(() => parseAgentBackend("other")).toThrow(/opencode/);
});

it("strips OpenCode configuration and service overrides, keeping provider environment and login paths", () => {
  expect(cliEnvironment({
    HOME: "/home/u", XDG_CONFIG_HOME: "/conf", XDG_DATA_HOME: "/data", XDG_STATE_HOME: "/state", XDG_CACHE_HOME: "/cache",
    OPENAI_API_KEY: "openai", ANTHROPIC_API_KEY: "anthropic", NG_OPENCODE_BIN: "/tool",
    OPENCODE_CONFIG: "/bogus", OPENCODE_CONFIG_CONTENT: "{}", OPENCODE_CONFIG_DIR: "/bogus", OPENCODE_DISABLE_PROJECT_CONFIG: "0",
    OPENCODE_SERVER_PASSWORD: "bogus", OPENCODE_SERVER_HOST: "bogus", OPENCODE_PASSWORD: "bogus", OPENCODE_DB: "/bogus",
  }, { engine: "opencode" })).toEqual({
    HOME: "/home/u", XDG_CONFIG_HOME: "/conf", XDG_DATA_HOME: "/data", XDG_STATE_HOME: "/state", XDG_CACHE_HOME: "/cache",
    OPENAI_API_KEY: "openai", ANTHROPIC_API_KEY: "anthropic",
  });
});

it("does not advertise an OpenCode version that can ignore the isolation policy", () => {
  const bin = join(dir, "old-opencode");
  writeFileSync(bin, "#!/bin/sh\n[ \"$1\" = --version ] && echo 'opencode v2.2.2'\n", { mode: 0o755 });
  expect(detectCli("opencode", { bin, env: { HOME: dir } })).toBeNull();
});

it("accepts a supported OpenCode version reported with two components", () => {
  const bin = join(dir, "opencode-short-version");
  writeFileSync(bin, "#!/bin/sh\n[ \"$1\" = --version ] && echo 'opencode v2.5'\n", { mode: 0o755 });
  expect(detectCli("opencode", { bin, env: { HOME: dir } })).toBe("2.5");
});
