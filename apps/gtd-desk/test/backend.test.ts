import { describe, expect, it } from "vitest";
import { selectBackend } from "../src/server/backend";

describe("CLI selection", () => {
  it("discovers all installed CLIs in order and uses the first as default", () => {
    const choice = selectBackend({}, { detect: engine => engine !== "claude" });
    expect(choice.engine).toBe("codex");
    expect(choice.runners).toEqual(["codex", "agy", "opencode", "cursor"]);
    expect(Object.keys(choice.kernelOptions.cli ?? {})).toEqual(["codex", "agy", "opencode", "cursor"]);
    expect(choice.kernelOptions.cli?.cursor?.bin).toBe("cursor-agent");
  });

  it("checks NG_CURSOR_BIN and passes its tier models", () => {
    const env = { NG_AGENT_BACKEND: "cursor", NG_CURSOR_BIN: "/tools/cursor-agent", NG_CURSOR_MODEL_STRONG: "composer-2.5" };
    const choice = selectBackend(env, { detect: (engine, bin) => engine === "cursor" && bin === env.NG_CURSOR_BIN });
    expect(choice.runners).toEqual(["cursor"]);
    expect(choice.kernelOptions).toEqual({ agentBackend: "cursor", cli: { cursor: { bin: env.NG_CURSOR_BIN, models: { strong: "composer-2.5" }, env } } });
    expect(() => selectBackend(env, { detect: () => false })).toThrow(/NG_CURSOR_BIN/);
  });

  it("checks the configured binary and passes its tier models", () => {
    const env = { NG_AGENT_BACKEND: "agy", NG_AGY_BIN: "/tools/agy", NG_AGY_MODEL_FAST: "fast" };
    const choice = selectBackend(env, { detect: (engine, bin) => engine === "agy" && bin === env.NG_AGY_BIN });
    expect(choice.runners).toEqual(["agy"]);
    expect(choice.kernelOptions).toEqual({ agentBackend: "agy", cli: { agy: { bin: env.NG_AGY_BIN, models: { fast: "fast" }, env } } });
    expect(() => selectBackend(env, { detect: () => false })).toThrow(/NG_AGY_BIN/);
  });

  it("rejects an unknown engine", () => {
    expect(() => selectBackend({ NG_AGENT_BACKEND: "invalid" })).toThrow(/unknown backend/);
  });

  it("uses the ordered runner list and prepares each runner's own executable and models", () => {
    const env = { NG_AGENT_RUNNERS: "codex, claude, codex", NG_CLAUDE_BIN: "/tools/claude", NG_CLAUDE_MODEL_STRONG: "opus" };
    const choice = selectBackend(env, { detect: (engine, bin) => engine === "codex" || bin === "/tools/claude" });
    expect(choice.engine).toBe("codex");
    expect(choice.runners).toEqual(["codex", "claude"]);
    expect(choice.kernelOptions.cli?.claude).toEqual({ bin: "/tools/claude", models: { strong: "opus" }, env });
    expect(choice.kernelOptions.cli?.codex).toEqual({ bin: "codex", env });
    expect(() => selectBackend({ NG_AGENT_RUNNERS: "codex,unknown" }, { detect: () => true })).toThrow(/unknown runner/);
    expect(() => selectBackend(env, { detect: (engine) => engine === "codex" })).toThrow(/NG_CLAUDE_BIN/);
  });
});

it("selects OpenCode from the ordered allowlist and passes its runtime configuration", () => {
  const env = { NG_AGENT_RUNNERS: "opencode,codex", NG_OPENCODE_BIN: "/tools/opencode", NG_OPENCODE_MODEL_STRONG: "opencode-go/pro" };
  const choice = selectBackend(env, { detect: (engine, bin) => engine === "codex" || bin === "/tools/opencode" });
  expect(choice).toMatchObject({
    engine: "opencode", runners: ["opencode", "codex"],
    kernelOptions: { agentBackend: "opencode", cli: { opencode: { bin: "/tools/opencode", models: { strong: "opencode-go/pro" }, env } } },
  });
  expect(() => selectBackend(env, { detect: (_, bin) => bin === "codex" })).toThrow(/NG_OPENCODE_BIN/);
  expect(() => selectBackend({}, { detect: () => false })).toThrow(/opencode/);
});
