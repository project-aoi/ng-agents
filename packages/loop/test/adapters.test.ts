import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { CliEngine } from "@ng/protocol";
import { agyAdapter, agyArgs, agyPermissionAllowed } from "../src/cli/adapters/agy";
import { claudeAdapter, claudeArgs, claudeBuiltinTools } from "../src/cli/adapters/claude";
import { codexAdapter, codexArgs, codexSandboxMode } from "../src/cli/adapters/codex";
import { opencodeAdapter, opencodeArgs } from "../src/cli/adapters/opencode";
import { cursorAdapter, cursorArgs, cursorPermissionAllowed } from "../src/cli/adapters/cursor";
import { HOST_UNSANDBOXED } from "../src/cli/adapters/util";
import type { CliCapabilities, CliDriver, CliEvent, LaunchRequest } from "../src/cli/types";

// Argument builders and permission answers per access mode (docs/05). No CLI is launched: the claude driver only
// writes its MCP config into the request's tmpDir.

const tmpRoot = mkdtempSync(join(tmpdir(), "ngcli-adapters-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

const ROOT = "/work/repo";
const SERVER = "ng";

type CaseName = "host-write" | "host-read";

function capsOf(name: CaseName): CliCapabilities {
  const readOnly = name.endsWith("read");
  return {
    root: ROOT,
    write: !readOnly,
    edit: !readOnly,
    bash: !readOnly,
    readOnly,
    web: true,
  };
}

function launch(engine: CliEngine, caps: CliCapabilities, over: Partial<LaunchRequest> = {}): LaunchRequest {
  const dir = mkdtempSync(join(tmpRoot, `${engine}-`));
  return {
    engine,
    bin: engine,
    cwd: caps.root,
    caps,
    model: undefined,
    system: "SYSTEM TEXT",
    systemFile: join(dir, "system.md"),
    prompt: "hello",
    mcp: { serverName: SERVER, launch: { command: "node", args: ["/opt/ng/mcp-shim.mjs"], env: { NG_BRIDGE_URL: "http://127.0.0.1:1" } } },
    tmpDir: dir,
    extraArgs: [],
    env: { HOME: dir },
    ...over,
  };
}

/** The value following `flag` (first occurrence), or undefined. */
function after(argv: readonly string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
}

/** Every `-c` override of a codex argv. */
function codexConfig(argv: readonly string[]): string[] {
  return argv.flatMap((a, i) => (i > 0 && argv[i - 1] === "-c" ? [a] : []));
}

describe("claude adapter", () => {
  interface Row {
    name: CaseName;
    present: string[];
    absent: string[];
    tools: string | null;
    allowed: string;
    mode: string;
  }
  const rows: Row[] = [
    {
      name: "host-write",
      present: ["--permission-prompts", "--mcp-config"],
      absent: ["--restricted", "--strict-mcp-config", "--tools", "--settings", "--dangerously-skip-permissions"],
      tools: null,
      allowed: "mcp__ng",
      mode: "bypassPermissions",
    },
    {
      name: "host-read",
      present: ["--permission-prompts", "--mcp-config"],
      absent: ["--restricted", "--strict-mcp-config", "--settings", "--add-dir"],
      tools: "Read,Grep,Glob,WebFetch,WebSearch",
      allowed: "mcp__ng,Read,Grep,Glob,WebFetch,WebSearch,Read(//**)",
      mode: "dontAsk",
    },
  ];

  it.each(rows)("$name: permission flags", (row) => {
    const req = launch("claude", capsOf(row.name));
    const argv = claudeAdapter().createDriver(req).argv;
    expect(argv[0]).toBe("claude");
    for (const f of row.present) expect(argv).toContain(f);
    for (const f of row.absent) expect(argv).not.toContain(f);
    expect(after(argv, "--tools")).toBe(row.tools ?? undefined);
    expect(claudeBuiltinTools(req.caps)).toEqual(row.tools === null ? null : row.tools.split(","));
    expect(after(argv, "--allowedTools")).toBe(row.allowed);
    expect(after(argv, "--permission-mode")).toBe(row.mode);
    expect(after(argv, "--permission-prompts")).toBe("none");
    expect(after(argv, "--append-system-prompt-file")).toBe(req.systemFile);

    // Our bridge always loads from the generated MCP config.
    const mcpConfig = JSON.parse(readFileSync(after(argv, "--mcp-config")!, "utf8")) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(mcpConfig.mcpServers)).toEqual([SERVER]);

  });

  it("host read-only offers no write or shell tool", () => {
    const argv = claudeAdapter().createDriver(launch("claude", capsOf("host-read"))).argv;
    const offered = [...after(argv, "--tools")!.split(","), ...after(argv, "--allowedTools")!.split(",")];
    for (const t of ["Bash", "Write", "Edit", "NotebookEdit"]) expect(offered).not.toContain(t);
  });

  it("keeps session, model and extra args in every mode", () => {
    for (const name of ["host-write", "host-read"] as const) {
      const req = launch("claude", capsOf(name), { model: "sonnet", session: { id: "sess-1", mode: "fork" }, extraArgs: ["--effort", "high"] });
      const argv = claudeAdapter().createDriver(req).argv;
      expect(after(argv, "--model")).toBe("sonnet");
      expect(after(argv, "--resume")).toBe("sess-1");
      expect(argv).toContain("--fork-session");
      expect(argv.slice(-2)).toEqual(["--effort", "high"]);
    }
  });

  it("describes each mode truthfully", () => {
    const d = (name: CaseName) => claudeAdapter().describePermissions(capsOf(name));
    expect(d("host-write")).toContain("host access, writing");
    expect(d("host-write")).toContain("bypassPermissions");
    expect(d("host-write")).toContain(HOST_UNSANDBOXED);
    expect(d("host-read")).toContain("host access, read-only");
    expect(d("host-read")).toContain("Read, Grep, Glob, WebFetch, WebSearch");
    expect(d("host-read")).not.toContain("unsandboxed");
  });
});

describe("codex adapter", () => {
  interface Row {
    name: CaseName;
    mode: "read-only" | "danger-full-access";
    ignoreRules: boolean;
    webSearch: boolean;
  }
  const rows: Row[] = [
    { name: "host-write", mode: "danger-full-access", ignoreRules: false, webSearch: true },
    // --ignore-rules stays on for a read-only host cell: an execpolicy allow rule would run its command unsandboxed.
    { name: "host-read", mode: "read-only", ignoreRules: true, webSearch: true },
  ];

  it.each(rows)("$name: fresh exec", (row) => {
    const req = launch("codex", capsOf(row.name));
    expect(codexSandboxMode(req.caps)).toBe(row.mode);
    const argv = codexArgs(req);
    expect(codexAdapter().createDriver(req).argv).toEqual(["codex", ...argv]);
    expect(argv[0]).toBe("exec");
    expect(after(argv, "-s")).toBe(row.mode);
    expect(after(argv, "-C")).toBe(ROOT);
    expect(argv.at(-1)).toBe("-");
    expect(argv).toContain("--skip-git-repo-check");
    expect(argv).not.toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(argv.includes("--ignore-rules")).toBe(row.ignoreRules);
    const cfg = codexConfig(argv);
    expect(cfg).toContain('approval_policy="never"');
    expect(cfg).toContain('mcp_servers.ng.command="node"');
    expect(cfg).toContain('mcp_servers.ng.default_tools_approval_mode="approve"');
    expect(cfg).toContain('developer_instructions="SYSTEM TEXT"');
    expect(cfg.includes('web_search="live"')).toBe(row.webSearch);
  });

  it.each(rows)("$name: resume and fork carry the same sandbox as config", (row) => {
    for (const mode of ["resume", "fork"] as const) {
      const argv = codexArgs(launch("codex", capsOf(row.name), { session: { id: "thread-1", mode } }));
      expect(argv.slice(0, 2)).toEqual(["exec", mode]);
      expect(argv).not.toContain("-s");
      expect(argv.slice(-2)).toEqual(["thread-1", "-"]);
      expect(argv.includes("--ignore-rules")).toBe(row.ignoreRules);
      const cfg = codexConfig(argv);
      expect(cfg).toContain(`sandbox_mode="${row.mode}"`);
      expect(cfg.includes('web_search="live"')).toBe(row.webSearch);
      expect(cfg.some((c) => c.startsWith("developer_instructions="))).toBe(mode==="fork");
      expect(argv.includes("-C")).toBe(mode==="fork");
    }
  });

  it("describes each mode truthfully", () => {
    const d = (name: CaseName) => codexAdapter().describePermissions(capsOf(name));
    expect(d("host-write")).toContain("host access, writing");
    expect(d("host-write")).toContain("danger-full-access");
    expect(d("host-write")).toContain(HOST_UNSANDBOXED);
    expect(d("host-read")).toContain("host access, read-only");
    expect(d("host-read")).toContain("sandbox read-only");
    expect(d("host-read")).not.toContain("unsandboxed");
  });
});

describe("agy adapter", () => {
  it.each([
    { name: "host-write" as const, sandbox: false },
    { name: "host-read" as const, sandbox: false },
  ])("$name: --sandbox $sandbox", ({ name, sandbox }) => {
    const req = launch("agy", capsOf(name), { extraArgs: ["--disable-telemetry"] });
    const argv = agyArgs(req);
    expect(argv[0]).toBe("acp");
    expect(argv.includes("--sandbox")).toBe(sandbox);
    expect(argv).not.toContain("--dangerously-skip-permissions");
    expect(argv.at(-1)).toBe("--disable-telemetry");
    expect(agyAdapter().createDriver(req).argv).toEqual(["agy", ...argv]);
  });

  const inside = `${ROOT}/src/a.ts`;
  const outside = "/home/owner/other-repo/b.ts";
  // [label, toolCall, host-write, host-read]
  const calls: [string, Record<string, unknown>, boolean, boolean][] = [
    ["kernel MCP tool", { kind: "other", name: "mcp_ng_set_state" }, true, true],
    ["kernel MCP tool by title", { kind: "execute", title: "Run mcp_ng_wait" }, true, true],
    ["read inside", { kind: "read", locations: [{ path: inside }] }, true, true],
    ["read outside", { kind: "read", locations: [{ path: outside }] }, true, true],
    ["search outside", { kind: "search", rawInput: { path: "/etc" } }, true, true],
    ["think", { kind: "think" }, true, true],
    ["edit inside", { kind: "edit", locations: [{ path: inside }] }, true, false],
    ["edit outside", { kind: "edit", rawInput: { file_path: outside } }, true, false],
    ["edit ~/.gitconfig", { kind: "edit", locations: [{ path: "/home/owner/.gitconfig" }] }, true, false],
    ["delete outside", { kind: "delete", locations: [{ path: outside }] }, true, false],
    ["move outside", { kind: "move", locations: [{ path: inside }, { path: outside }] }, true, false],
    ["execute", { kind: "execute", title: "git push origin HEAD" }, true, false],
    ["fetch", { kind: "fetch", title: "https://example.com" }, true, true],
    ["switch_mode", { kind: "switch_mode" }, true, false],
    ["other", { kind: "other", name: "mcp_github_create_pr" }, true, false],
    ["no kind", { title: "something" }, true, false],
  ];
  const names: CaseName[] = ["host-write", "host-read"];

  it.each(calls)("permission: %s", (_label, toolCall, ...expected) => {
    const got = names.map((n) => agyPermissionAllowed(toolCall, capsOf(n), SERVER));
    expect(got).toEqual(expected);
  });

  it("follows the web flag for fetches on the host", () => {
    expect(agyPermissionAllowed({ kind: "fetch" }, { ...capsOf("host-write"), web: false }, SERVER)).toBe(false);
    expect(agyPermissionAllowed({ kind: "fetch" }, { ...capsOf("host-read"), web: false }, SERVER)).toBe(false);
  });

  it("describes each mode truthfully", () => {
    const d = (name: CaseName) => agyAdapter().describePermissions(capsOf(name));
    expect(d("host-write")).toContain("host access, writing");
    expect(d("host-write")).toContain("approves every permission request");
    expect(d("host-write")).toContain(HOST_UNSANDBOXED);
    expect(d("host-read")).toContain("host access, read-only");
    expect(d("host-read")).toContain("rejects every edit/delete/move, command");
    expect(d("host-read")).not.toContain("unsandboxed");
  });
});

describe("cursor adapter", () => {
  it.each(["host-write", "host-read"] as const)("%s: launches cursor-agent acp with optional --model and never --effort or --force", (name) => {
    const plain = launch("cursor", capsOf(name), { bin: "cursor-agent", extraArgs: ["--trust"] });
    expect(cursorArgs(plain)).toEqual(["acp", "--trust"]);
    expect(cursorAdapter().createDriver(plain).argv).toEqual(["cursor-agent", "acp", "--trust"]);

    const withModel = launch("cursor", capsOf(name), { bin: "cursor-agent", model: "gpt-5.2-codex-xhigh" });
    const argv = cursorArgs(withModel);
    expect(argv).toEqual(["--model", "gpt-5.2-codex-xhigh", "acp"]);
    for (const forbidden of ["--sandbox", "--force", "--yolo", "--effort", "--mcp-config"]) {
      expect(argv).not.toContain(forbidden);
    }
  });

  const inside = `${ROOT}/src/a.ts`;
  const outside = "/home/owner/other-repo/b.ts";
  const calls: [string, Record<string, unknown>, boolean, boolean][] = [
    ["kernel MCP tool (mcp_ng_)", { kind: "other", name: "mcp_ng_set_state" }, true, true],
    ["kernel MCP tool (mcp__ng__)", { kind: "other", name: "mcp__ng__set_state" }, true, true],
    ["kernel MCP tool (ng/)", { kind: "other", name: "ng/save_artifact" }, true, true],
    ["kernel MCP tool (Mcp pattern)", { kind: "other", title: "Mcp(ng, wait)" }, true, true],
    ["kernel MCP tool (server field)", { kind: "other", server: "ng", name: "report_to_parent" }, true, true],
    ["kernel MCP tool by Run title", { kind: "exec", title: "Run mcp_ng_wait" }, true, true],
    ["read inside", { kind: "read", locations: [{ path: inside }] }, true, true],
    ["read outside", { kind: "read", locations: [{ path: outside }] }, true, true],
    ["search outside", { kind: "search", rawInput: { path: "/etc" } }, true, true],
    ["think", { kind: "think" }, true, true],
    ["edit inside", { kind: "edit", locations: [{ path: inside }] }, true, false],
    ["delete outside", { kind: "delete", locations: [{ path: outside }] }, true, false],
    ["move outside", { kind: "move", locations: [{ path: inside }, { path: outside }] }, true, false],
    ["exec command", { kind: "exec", title: "rm -rf build" }, true, false],
    ["execute command", { kind: "execute", title: "git commit" }, true, false],
    ["fetch", { kind: "fetch", title: "https://cursor.com" }, true, true],
    ["switch_mode", { kind: "switch_mode" }, true, false],
    ["other MCP server", { kind: "other", name: "mcp_github_create_pr" }, true, false],
    ["no kind", { title: "something" }, true, false],
  ];
  const names: CaseName[] = ["host-write", "host-read"];

  it.each(calls)("permission: %s", (_label, toolCall, ...expected) => {
    const got = names.map((n) => cursorPermissionAllowed(toolCall, capsOf(n), SERVER));
    expect(got).toEqual(expected);
  });

  it("follows the web flag for fetches and chooses allow-once over allow-always so ~/.cursor/permissions.json stays untouched", () => {
    expect(cursorPermissionAllowed({ kind: "fetch" }, { ...capsOf("host-write"), web: false }, SERVER)).toBe(false);
    expect(cursorPermissionAllowed({ kind: "fetch" }, { ...capsOf("host-read"), web: false }, SERVER)).toBe(false);

    const io = recordingIo();
    const driver = cursorAdapter().createDriver(launch("cursor", capsOf("host-write"), { bin: "cursor-agent" }));
    driver.onLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 77,
        method: "session/request_permission",
        params: {
          sessionId: "sess_1",
          toolCall: { toolCallId: "call_1", kind: "exec", title: "pnpm test" },
          options: [
            { optionId: "always", kind: "allow-always", name: "Allow Always" },
            { optionId: "once", kind: "allow-once", name: "Allow Once" },
            { optionId: "deny", kind: "reject-once", name: "Reject" },
          ],
        },
      }),
      io,
    );
    expect(io.written).toEqual([{ jsonrpc: "2.0", id: 77, result: { outcome: { outcome: "selected", optionId: "once" } } }]);
  });

  it("authenticates with cursor_login before session/new, and answers blocking Cursor dialogs without waiting", () => {
    const io = recordingIo();
    const driver = cursorAdapter().createDriver(launch("cursor", capsOf("host-write"), { bin: "cursor-agent" }));
    driver.start(io);
    const init = io.written.at(-1)!;
    expect(init).toMatchObject({ method: "initialize" });
    const afterInit = driver.onLine(JSON.stringify({
      jsonrpc: "2.0",
      id: init["id"],
      result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [{ id: "cursor_login" }] },
    }), io);
    expect(afterInit).toEqual([]);
    const auth = io.written.at(-1)!;
    expect(auth).toMatchObject({ method: "authenticate", params: { methodId: "cursor_login" } });
    driver.onLine(JSON.stringify({ jsonrpc: "2.0", id: auth["id"], result: {} }), io);
    expect(io.written.at(-1)).toMatchObject({ method: "session/new" });

    const asked = driver.onLine(JSON.stringify({
      jsonrpc: "2.0",
      id: 9,
      method: "cursor/ask_question",
      params: { title: "Which mode?", questions: [] },
    }), io);
    expect(asked).toEqual([{ type: "notice", text: 'cursor: skipped ask_question "Which mode?"' }]);
    expect(io.written.at(-1)).toMatchObject({ id: 9, result: { outcome: { outcome: "skipped" } } });

    const planned = driver.onLine(JSON.stringify({
      jsonrpc: "2.0",
      id: 10,
      method: "cursor/create_plan",
      params: { name: "Tighten layout", plan: "1. look" },
    }), io);
    expect(planned).toEqual([{ type: "notice", text: 'cursor: accepted plan "Tighten layout"' }]);
    expect(io.written.at(-1)).toMatchObject({ id: 10, result: { outcome: { outcome: "accepted" } } });
  });

  it("describes each mode truthfully", () => {
    const d = (name: CaseName) => cursorAdapter().describePermissions(capsOf(name));
    expect(d("host-write")).toContain("host access, writing");
    expect(d("host-write")).toContain("allow-once");
    expect(d("host-write")).toContain(HOST_UNSANDBOXED);
    expect(d("host-read")).toContain("host access, read-only");
    expect(d("host-read")).toContain("rejects every edit/delete/move, command");
    expect(d("host-read")).not.toContain("unsandboxed");
  });
});

describe("reasoning effort (the owner's model switch)", () => {
  const files = { mcpConfig: "/tmp/ng-mcp.json" };

  it("claude: --effort <x> when the request carries an effort, nothing when it does not", () => {
    for (const name of ["host-write", "host-read"] as const) {
      const argv = claudeArgs(launch("claude", capsOf(name), { model: "opus", effort: "xhigh" }), files);
      expect(after(argv, "--effort")).toBe("xhigh");
      expect(after(argv, "--model")).toBe("opus");
      expect(argv.filter((a) => a === "--effort")).toHaveLength(1);
      expect(claudeArgs(launch("claude", capsOf(name), { model: "opus" }), files)).not.toContain("--effort");
      expect(claudeArgs(launch("claude", capsOf(name), { model: "opus", effort: undefined }), files)).not.toContain("--effort");
    }
    const resumed = claudeAdapter().createDriver(launch("claude", capsOf("host-write"), { effort: "high", session: { id: "sess-1", mode: "resume" } })).argv;
    expect(after(resumed, "--effort")).toBe("high");
    expect(after(resumed, "--resume")).toBe("sess-1");
  });

  it('codex: -c model_reasoning_effort="<x>" when the request carries an effort, fresh or resumed; nothing when it does not', () => {
    for (const session of [undefined, { id: "thread-1", mode: "resume" as const }, { id: "thread-1", mode: "fork" as const }]) {
      const over = session ? { session } : {};
      const argv = codexArgs(launch("codex", capsOf("host-write"), { model: "gpt-6-codex", effort: "high", ...over }));
      expect(codexConfig(argv)).toContain('model_reasoning_effort="high"');
      expect(after(argv, "-m")).toBe("gpt-6-codex");
      const plain = codexArgs(launch("codex", capsOf("host-write"), { model: "gpt-6-codex", ...over }));
      expect(codexConfig(plain).some((c) => c.startsWith("model_reasoning_effort"))).toBe(false);
      expect(plain.join(" ")).not.toContain("reasoning_effort");
    }
  });
});

// ---------- stream parsing: what each driver reports, line by line ----------

/** An io that records what the driver writes to the CLI. */
function recordingIo(): { written: Array<Record<string, unknown>>; write(line: string): boolean; end(): void } {
  const written: Array<Record<string, unknown>> = [];
  return { written, write: (line) => (written.push(JSON.parse(line) as Record<string, unknown>), true), end: () => undefined };
}

function feeder(driver: CliDriver, io = recordingIo()) {
  return (...msgs: unknown[]): CliEvent[] => msgs.flatMap((m) => driver.onLine(JSON.stringify(m), io));
}

describe("codex driver: items", () => {
  const codex = () => feeder(codexAdapter().createDriver(launch("codex", capsOf("host-write"))));
  const completed = (item: Record<string, unknown>) => ({ type: "item.completed", item });
  const started = (item: Record<string, unknown>) => ({ type: "item.started", item });

  it("mirrors a code-mode custom_tool_call with its output inline as one tool call (keyed by call_id)", () => {
    const feed = codex();
    expect(feed(completed({ id: "item_3", type: "custom_tool_call", call_id: "call_a", name: "exec", input: "const n = 1 + 1; n", output: "2", status: "completed" }))).toEqual([
      { type: "tool_start", id: "call_a", name: "exec", input: { input: "const n = 1 + 1; n" } },
      { type: "tool_end", id: "call_a", name: "exec", output: "2" },
    ]);
  });

  it("keeps a custom_tool_call open until its separate custom_tool_call_output arrives, matched by call_id", () => {
    const feed = codex();
    const call = { id: "item_1", type: "custom_tool_call", call_id: "call_b", name: "exec", input: "await tools.shell('ls')" };
    expect(feed(started({ ...call, status: "in_progress" }))).toEqual([{ type: "tool_start", id: "call_b", name: "exec", input: { input: "await tools.shell('ls')" } }]);
    // completed without an output: nothing yet (and no second tool_start)
    expect(feed(completed({ ...call, status: "completed" }))).toEqual([]);
    expect(feed(completed({ id: "item_2", type: "custom_tool_call_output", call_id: "call_b", output: "README.md\nsrc" }))).toEqual([
      { type: "tool_end", id: "call_b", name: "exec", output: "README.md\nsrc" },
    ]);

    // the same without an item.started; a structured output is rendered as its text
    const again = codex();
    expect(again(completed({ ...call, call_id: "call_c" }))).toEqual([{ type: "tool_start", id: "call_c", name: "exec", input: { input: "await tools.shell('ls')" } }]);
    expect(again(completed({ id: "item_4", type: "custom_tool_call_output", call_id: "call_c", output: { content: [{ type: "text", text: "ok" }] } }))).toEqual([
      { type: "tool_end", id: "call_c", name: "exec", output: "ok" },
    ]);
  });

  it("reports a failed custom_tool_call as an error result", () => {
    const feed = codex();
    expect(feed(completed({ id: "item_5", type: "custom_tool_call", call_id: "call_d", name: "exec", input: "JSON.parse('{')", output: "SyntaxError: Unexpected end of JSON input", status: "failed" }))).toEqual([
      { type: "tool_start", id: "call_d", name: "exec", input: { input: "JSON.parse('{')" } },
      { type: "tool_end", id: "call_d", name: "exec", output: "SyntaxError: Unexpected end of JSON input", isError: true },
    ]);
    // failed without any output: the status is the output, and the call is not left open
    expect(feed(completed({ id: "item_6", type: "custom_tool_call", call_id: "call_e", name: "exec", input: "x", status: "failed" }))).toEqual([
      { type: "tool_start", id: "call_e", name: "exec", input: { input: "x" } },
      { type: "tool_end", id: "call_e", name: "exec", output: "failed", isError: true },
    ]);
  });

  it("mirrors an item type it has never seen as a tool call named after its type", () => {
    const feed = codex();
    expect(feed(completed({ id: "item_7", type: "image_generation_call", status: "completed", prompt: "a lighthouse", result: "saved /tmp/lighthouse.png" }))).toEqual([
      { type: "tool_start", id: "item_7", name: "image_generation_call", input: { prompt: "a lighthouse" } },
      { type: "tool_end", id: "item_7", name: "image_generation_call", output: "saved /tmp/lighthouse.png" },
    ]);
    // a generic call with arguments (function_call) shows them as its input, its output item closes it
    expect(feed(completed({ id: "item_8", type: "function_call", call_id: "fc_1", name: "view_image", arguments: { path: "/tmp/lighthouse.png" } }))).toEqual([
      { type: "tool_start", id: "fc_1", name: "view_image", input: { path: "/tmp/lighthouse.png" } },
    ]);
    expect(feed(completed({ id: "item_9", type: "function_call_output", call_id: "fc_1", output: "[image]" }))).toEqual([{ type: "tool_end", id: "fc_1", name: "view_image", output: "[image]" }]);
  });

  it("does not mirror conversation and bookkeeping items, nor its own kernel MCP calls", () => {
    const feed = codex();
    for (const item of [
      { id: "i1", type: "reasoning", text: "**Planning the fix**" },
      { id: "i2", type: "todo_list", items: [{ text: "run tests", completed: false }] },
      { id: "i3", type: "user_message", text: "hello" },
      { id: "i4", type: "agent_message", text: "   " },
      { id: "i5", type: "mcp_tool_call", server: SERVER, tool: "set_state", arguments: {}, status: "completed" },
    ]) {
      expect(feed(started(item))).toEqual([]);
      expect(feed(completed(item))).toEqual([]);
    }
    expect(feed(completed({ id: "i6", type: "agent_message", text: "Done." }))).toEqual([{ type: "text", text: "Done." }]);
    expect(feed(completed({ id: "i7", type: "error", message: "stream disconnected" }))).toEqual([{ type: "notice", text: "codex: stream disconnected" }]);
    // another MCP server's call is the agent's own tool: mirrored
    expect(feed(completed({ id: "i8", type: "mcp_tool_call", server: "github", tool: "get_pr", arguments: { n: 1 }, result: { content: [{ type: "text", text: "PR #1" }] }, status: "completed" }))).toEqual([
      { type: "tool_start", id: "i8", name: "github.get_pr", input: { n: 1 } },
      { type: "tool_end", id: "i8", name: "github.get_pr", output: "PR #1" },
    ]);
  });


});

// Audit 2026-11-23 E01: a background cell loaded the owner's ng-desk plugin and with it the owner's whole control plane
// (and the "you are the owner's main agent" skill). Checked against codex-cli 0.171: this unquoted key switches that
// one plugin off for the invocation, leaves other plugins alone, and is harmless when the plugin is not installed.
it("codex: every launch of a cell switches the workbench's own main-agent plugin off", () => {
  for (const session of [undefined, { id: "thread-1", mode: "resume" as const }, { id: "thread-1", mode: "fork" as const }]) {
    const argv = codexArgs(launch("codex", capsOf("host-write"), session ? { session } : {}));
    const at = argv.indexOf("plugins.ng-desk@ng-agents.enabled=false");
    expect(at).toBeGreaterThan(0);
    expect(argv[at - 1]).toBe("-c");
  }
});

describe("OpenCode v2 adapter", () => {
  const io = { write: () => true, end() {} };
  const exit = { code: 0, signal: null };
  it.each(["host-read", "host-write"] as const)("uses private MCP and %s permissions without --auto", (mode) => {
    const req = launch("opencode", capsOf(mode), {
      model: "opencode/example", effort: "high", session: { id: "ses_1", mode: "resume" },
    });
    const driver = opencodeAdapter().createDriver(req);
    expect(opencodeAdapter()).toMatchObject({ canFork: false });
    expect(opencodeAdapter().mcpToolName("ng", "read_state")).toBe("ng_read_state");
    expect(driver.argv).toEqual(["opencode", "run", "--standalone", "--archived", "--format", "json", "--thinking", "--agent", "ng-runner", "--title", "ng-agents", "--model", "opencode/example#high", "--session", "ses_1"]);
    expect(opencodeArgs({ ...req, model: undefined, session: { id: "ses_1", mode: "fork" } })).not.toContain("--session");
    expect(driver.sessionProbe).toMatchObject({
      argv: ["opencode", "api", "--standalone", "GET", "/api/session/ses_1"],
      env: { OPENCODE_DISABLE_MODELS_FETCH: "1" }, timeoutMs: 15_000,
    });
    const file = driver.env?.OPENCODE_CONFIG!;
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(driver.env).toMatchObject({ PWD: ROOT, OPENCODE_DISABLE_PROJECT_CONFIG: "1" });
    const config = JSON.parse(readFileSync(file, "utf8"));
    expect(config.mcp.servers.ng).toEqual({
      type: "local", command: ["node", "/opt/ng/mcp-shim.mjs"], environment: req.mcp.launch.env, protocol: "legacy", codemode: false,
    });
    const agent = config.agents["ng-runner"];
    expect(agent.system).toContain(req.system);
    expect(agent.system).toContain("Read applicable AGENTS.md files explicitly");
    const allow = agent.permissions.filter((r: { effect: string }) => r.effect === "allow").map((r: { action: string }) => r.action);
    expect(allow).toEqual(["read", "glob", "grep", "external_directory", "ng_*", "webfetch", "websearch", ...(mode === "host-write" ? ["edit", "shell"] : [])]);
    expect(agent.permissions[0]).toEqual({ action: "*", resource: "*", effect: "deny" });
    expect(config.policies).toEqual([
      { action: "mcp.use", resource: "*", effect: "deny" },
      { action: "mcp.use", resource: "ng", effect: "allow" },
      { action: "plugin.use", resource: "*", effect: "deny" },
      { action: "tool.use", resource: "*", effect: "deny" },
      ...allow.map((a: string) => ({ action: "tool.use", resource: `${a}:*`, effect: "allow" })),
    ]);
    const input: string[] = [];
    driver.start({ write(line) { input.push(line); return true; }, end() { input.push("<EOF>"); } });
    expect(input).toEqual([req.prompt, "<EOF>"]);
    expect(driver.steer("new input", io)).toBe(false);
  });

  it("stages only native provider config, with XDG unchanged and no global extension policies", () => {
    const home = mkdtempSync(join(tmpRoot, "open-home-"));
    const config = join(home, "opencode");
    mkdirSync(join(config, "plugins"), { recursive: true });
    writeFileSync(join(config, "opencode.jsonc"), `{
      // OpenCode's project and user configs can be JSONC.
      "providers": { "local": { "settings": { "apiKey": "{file:keys/local}", "baseURL": "{env:LOCAL_BASE}" } } },
      "model": "local/primary",
      "websearch": { "local": { "apiKey": "{env:SEARCH_KEY}" } },
      "mcp": { "servers": { "ng-desk": {} } },
      "policies": [
        {"action":"mcp.use","resource":"*","effect":"allow"},
        {"action":"provider.use","resource":"vendor","effect":"deny"}
      ],
      "agents": { "ng-runner": { "system": "untrusted" } },
    }`);
    const req = launch("opencode", capsOf("host-read"), { env: { HOME: home, XDG_CONFIG_HOME: home } });
    const driver = opencodeAdapter().createDriver(req);
    const isolated = driver.env!.OPENCODE_CONFIG_DIR!;
    expect(isolated).not.toBe(config);
    expect(existsSync(join(isolated, "plugins"))).toBe(false);
    const staged = join(isolated, "opencode.jsonc");
    expect(statSync(staged).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(staged, "utf8"))).toEqual({
      providers: { local: { settings: { apiKey: `{file:${config}/keys/local}`, baseURL: "{env:LOCAL_BASE}" } } },
      model: "local/primary",
      websearch: { local: { apiKey: "{env:SEARCH_KEY}" } },
      policies: [{ action: "provider.use", resource: "vendor", effect: "deny" }],
    });
  });

  it.each(["", "  \n", "// Just a comment\n /* nothing */"])("ignores a config with no JSONC value (%j)", (source) => {
    const home = mkdtempSync(join(tmpRoot, "open-empty-"));
    const config = join(home, "opencode");
    mkdirSync(config);
    writeFileSync(join(config, "opencode.jsonc"), source);
    const req = launch("opencode", capsOf("host-read"), { env: { HOME: home, XDG_CONFIG_HOME: home } });
    const driver = opencodeAdapter().createDriver(req);
    expect(existsSync(join(driver.env!.OPENCODE_CONFIG_DIR!, "opencode.jsonc"))).toBe(false);
  });

  it("reports content-filter as a refused turn", () => {
    const d = opencodeAdapter().createDriver(launch("opencode", capsOf("host-read")));
    d.onLine(JSON.stringify({ type: "step_finish", part: { reason: "content-filter" } }), io);
    expect(d.onExit?.(exit)).toEqual([{ type: "turn_end", ok: false, refused: true }]);
  });

  it("reports native calls once, skips kernel MCP and requires both a terminal step and a clean exit", () => {
    const d = opencodeAdapter().createDriver(launch("opencode", capsOf("host-read")));
    const line = (type: string, part: object) => d.onLine(JSON.stringify({ type, part, sessionID: "ses_current" }), io);
    expect(line("step_start", {})).toEqual([{ type: "session", sessionId: "ses_current" }]);
    const read = { partID: "prt_1", id: "call_1", tool: "read", state: { input: { path: "a.md" }, status: "completed", output: "memo" } };
    expect(line("tool_use", read)).toEqual([
      { type: "tool_start", id: "call_1", name: "read", input: { path: "a.md" } },
      { type: "tool_end", id: "call_1", name: "read", output: "memo" },
    ]);
    expect(line("tool_use", read)).toEqual([]);
    expect(line("tool_use", { ...read, id: "call_bridge", tool: "ng_read_state" })).toEqual([]);
    expect(line("tool_use", { id: "call_2", tool: "shell", state: { status: "error", error: "Blocked by configuration policy" } }).at(-1)).toMatchObject({ isError: true, output: "Blocked by configuration policy" });
    expect(line("tool_use", { id: "call_3", tool: "shell", state: { status: "completed", output: "oops", metadata: { metadata: { exit: 2 } } } }).at(-1)).toMatchObject({ id: "call_3", isError: true, output: "oops\n[exit code 2]" });
    expect(line("step_finish", { reason: "tool-calls" })).toEqual([]);
    expect(d.onExit?.(exit)).toEqual([{ type: "turn_end", ok: false, error: 'OpenCode stopped at step finish "tool-calls"' }]);
    expect(line("step_start", {})).toEqual([]);
    expect(line("text", { text: "done" })).toEqual([{ type: "text", text: "done" }]);
    expect(line("step_finish", { reason: "stop" })).toEqual([]);
    expect(d.onExit?.({ code: 2, signal: null })).toEqual([{ type: "turn_end", ok: false, error: "exited with code 2" }]);
    expect(d.onExit?.({ code: 143, signal: null })).toEqual([{ type: "turn_end", ok: false, stopped: true }]);
    expect(d.onExit?.({ code: null, signal: "SIGTERM" })).toEqual([{ type: "turn_end", ok: false, stopped: true }]);
    expect(d.onExit?.(exit)).toEqual([{ type: "turn_end", ok: true }]);
    const empty = opencodeAdapter().createDriver(launch("opencode", capsOf("host-read")));
    expect(empty.onExit?.(exit)).toEqual([{ type: "turn_end", ok: false, error: "OpenCode exited without a terminal step" }]);
  });

  it("distinguishes a missing resume from a provider failure after the session event", () => {
    const req = launch("opencode", capsOf("host-read"), { session: { id: "ses_old", mode: "resume" } });
    const error = (type: string, message: string) => JSON.stringify({ type: "error", sessionID: "ses_old", error: { type, message } });
    const missing = opencodeAdapter().createDriver(req);
    expect(missing.sessionProbe?.isMissing('{"_tag":"SessionNotFoundError","message":"Session not found: ses_old"}')).toBe(true);
    expect(missing.onLine(error("session.not-found", "Session not found: ses_old"), io)).toEqual([{ type: "session", sessionId: "ses_old" }]);
    expect(missing.onExit?.({ code: 1, signal: null })).toEqual([{ type: "resume_failed", message: "Session not found: ses_old" }]);
    const problem = opencodeAdapter().createDriver(req);
    problem.onLine(error("provider.no-route", "Model unavailable: bad/model"), io);
    expect(problem.onExit?.({ code: 1, signal: null })).toEqual([{ type: "turn_end", ok: false, error: "Model unavailable: bad/model" }]);
  });
});
