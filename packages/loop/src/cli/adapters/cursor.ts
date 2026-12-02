import type { CliAdapter, CliCapabilities, CliDriver, CliEvent, DriverIO, LaunchRequest } from "../types";
import { asRecord, contentText, HOST_UNSANDBOXED, str } from "./util";

/**
 * Cursor Agent CLI through its Agent Client Protocol server (`cursor-agent acp`, JSON-RPC 2.0 over stdio).
 *
 * - Print mode (`cursor-agent -p`) has no per-invocation `--mcp-config` or `--append-system-prompt` flag (it only reads
 *   global `~/.cursor/mcp.json` and workspace `.cursor/mcp.json`). ACP passes the kernel's `ng` bridge dynamically in
 *   `session/new` and `session/load` (`mcpServers`), so nothing is written to `~/.cursor` or the user's repository,
 *   and the owner's Cursor login, skills, MCP servers and `~/.cursor/chats` / `~/.cursor/acp-sessions` stay intact.
 * - System instructions: Cursor ACP has no system-prompt flag, so a fresh session prepends `<instructions>…</instructions>`
 *   once on its first `session/prompt`; resumed sessions already hold those instructions in their history.
 * - Model selection: Cursor CLI takes `--model <id>` at launch (reasoning effort variants are part of the model id,
 *   resolved by `launchChoice`).
 * - Handshake: `initialize`, then `authenticate` with `methodId: "cursor_login"` (the documented ACP auth method; a
 *   missing method falls through). Login itself stays on the owner's `agent login` / `CURSOR_API_KEY`.
 * - Session resume: uses `session/resume` when advertised in `agentCapabilities.sessionCapabilities`, otherwise ACP
 *   `session/load` (ignoring historical `session/update` replay chunks until `session/load` resolves).
 * - Permissions: answers `session/request_permission` per call from the cell's capabilities (`cursorPermissionAllowed`),
 *   selecting `allow-once` / `reject-once` (never `allow-always`, which would persist rules in `~/.cursor/permissions.json`).
 * - Blocking Cursor extensions (`cursor/ask_question`, `cursor/create_plan`) are answered immediately so a headless cell
 *   does not wait on a dialog this client does not show. Notifications are ignored.
 * - Steer: `session/cancel` cancels the running prompt, then `session/prompt` sends the steer in the same process.
 */
export function cursorAdapter(): CliAdapter {
  return {
    engine: "cursor",
    defaultBin: "cursor-agent",
    defaultModels: { strong: "", fast: "" },
    canFork: false,
    mcpToolName: (server, tool) => `mcp_${server}_${tool}`,
    createDriver: (req) => new CursorDriver(req),
    describePermissions,
    readOnlyHowTo: (caps) =>
      `Read with your file viewing and search tools (any path on this machine)${caps.web ? ", and fetch web pages when needed" : ""}. Requests to edit files or to run commands are rejected in this session.`,
  };
}

export function cursorArgs(req: LaunchRequest): string[] {
  return [...(req.model ? ["--model", req.model] : []), "acp", ...req.extraArgs];
}

function describePermissions(caps: CliCapabilities): string {
  const web = caps.web ? "web fetches, " : "";
  if (!caps.readOnly) {
    return `cursor: host access, writing — the kernel's ACP client approves every permission request per call with allow-once (edits/deletes/moves anywhere, commands, ${web}MCP tools, mode switches); no --sandbox; ${HOST_UNSANDBOXED}.`;
  }
  return `cursor: host access, read-only — the kernel's ACP client approves reads and searches anywhere, ${web}and the kernel's MCP tools, and rejects every edit/delete/move, command, mode switch and unclassified request (enforced per call by the client; relies on cursor-agent asking, which its default mode does unless the owner's cli-config.json pre-allows a rule); no --sandbox.`;
}

type Pending = "initialize" | "authenticate" | "session" | "prompt";

const PERMISSION_KINDS_READ = new Set(["read", "search", "think"]);

function matchesBridgeName(raw: string | undefined, serverName: string): boolean {
  if (!raw) return false;
  return (
    raw.startsWith(`mcp_${serverName}_`) ||
    raw.startsWith(`mcp__${serverName}__`) ||
    raw.startsWith(`${serverName}/`) ||
    raw.startsWith(`${serverName}:`) ||
    raw.startsWith(`Mcp(${serverName},`) ||
    raw.startsWith(`Mcp(${serverName}:`)
  );
}

function isBridgeTool(toolCall: Record<string, unknown>, serverName: string): boolean {
  if (str(toolCall["server"]) === serverName || str(toolCall["mcpServer"]) === serverName) return true;
  const name = str(toolCall["name"]);
  const title = str(toolCall["title"]);
  if (matchesBridgeName(name, serverName) || matchesBridgeName(title, serverName)) return true;
  if (title?.startsWith("Run ") && matchesBridgeName(title.slice(4).trim(), serverName)) return true;
  return false;
}

/**
 * Decide one `session/request_permission` from the cell's capabilities (exported for tests).
 * Cursor ACP tool kinds include read, search, think, fetch, edit, delete, move, exec/execute, switch_mode, other.
 */
export function cursorPermissionAllowed(toolCall: Record<string, unknown>, caps: CliCapabilities, serverName: string): boolean {
  if (isBridgeTool(toolCall, serverName)) return true;
  const kind = str(toolCall["kind"]) ?? "other";
  if (kind === "fetch") return caps.web;
  return !caps.readOnly || PERMISSION_KINDS_READ.has(kind);
}

function pickPermissionOption(options: readonly Record<string, unknown>[], allowed: boolean): Record<string, unknown> | undefined {
  if (allowed) {
    return (
      options.find((o) => o["kind"] === "allow-once" || o["kind"] === "allow_once") ??
      options.find((o) => {
        const k = String(o["kind"] ?? "");
        return k.startsWith("allow") && k !== "allow-always" && k !== "allow_always";
      }) ??
      options.find((o) => String(o["kind"] ?? "").startsWith("allow"))
    );
  }
  return (
    options.find((o) => o["kind"] === "reject-once" || o["kind"] === "reject_once") ??
    options.find((o) => String(o["kind"] ?? "").startsWith("reject"))
  );
}

class CursorDriver implements CliDriver {
  readonly argv: readonly string[];
  readonly #req: LaunchRequest;
  readonly #pending = new Map<number, Pending>();
  readonly #native = new Map<string, string>();
  readonly #finished = new Set<string>();
  #nextId = 1;
  #sessionId: string | null = null;
  #promptId: number | null = null;
  #canResume = false;
  #initialPromptSent = false;
  #systemSent = false;
  #loadingSession = false;
  #queued: string[] = [];
  #text = "";
  #cancelled = false;

  constructor(req: LaunchRequest) {
    this.#req = req;
    this.argv = [req.bin, ...cursorArgs(req)];
  }

  #request(io: DriverIO, method: string, params: unknown, kind: Pending): number | null {
    const id = this.#nextId++;
    this.#pending.set(id, kind);
    if (!io.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }))) {
      this.#pending.delete(id);
      return null;
    }
    return id;
  }

  #prompt(io: DriverIO, text: string): boolean {
    this.#cancelled = false;
    const withSystem = !this.#req.session && !this.#systemSent && this.#req.system.trim().length > 0;
    if (withSystem) this.#systemSent = true;
    const body = withSystem ? `<instructions>\n${this.#req.system}\n</instructions>\n\n${text}` : text;
    const id = this.#request(io, "session/prompt", { sessionId: this.#sessionId, prompt: [{ type: "text", text: body }] }, "prompt");
    if (id === null) return false;
    this.#promptId = id;
    return true;
  }

  start(io: DriverIO): void {
    this.#request(
      io,
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "ng-agents", version: "0.1.0" },
      },
      "initialize",
    );
  }

  steer(text: string, io: DriverIO): boolean {
    if (!this.#initialPromptSent) {
      this.#queued.push(text);
      return true;
    }
    if (this.#promptId !== null) {
      const ok = this.#sendCancel(io);
      if (!ok) return false;
      this.#queued.push(text);
      return true;
    }
    return this.#prompt(io, text);
  }

  #sendCancel(io: DriverIO): boolean {
    if (this.#promptId === null || !this.#sessionId) return false;
    if (this.#cancelled) return true;
    const ok = io.write(JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.#sessionId } }));
    if (ok) this.#cancelled = true;
    return ok;
  }

  interrupt(io: DriverIO): void {
    this.#sendCancel(io);
  }

  finish(io: DriverIO): void {
    io.end();
  }

  onLine(line: string, io: DriverIO): CliEvent[] {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return [];
    }
    const out: CliEvent[] = [];
    const method = str(msg["method"]);
    if (method && msg["id"] !== undefined) {
      this.#agentRequest(msg, method, io, out);
      return out;
    }
    if (method === "session/update") {
      // ACP `session/load` replays historical turns via `session/update` before answering `session/load`; ignore those.
      if (!this.#loadingSession) this.#update(asRecord(asRecord(msg["params"])["update"]), out);
      return out;
    }
    if (method) return out;
    const id = typeof msg["id"] === "number" ? msg["id"] : Number(msg["id"]);
    const kind = this.#pending.get(id);
    if (!kind) return out;
    this.#pending.delete(id);
    const error = msg["error"] !== undefined ? asRecord(msg["error"]) : null;
    const result = asRecord(msg["result"]);
    switch (kind) {
      case "initialize": {
        if (error) {
          out.push({ type: "turn_end", ok: false, error: `cursor acp initialize failed: ${str(error["message"]) ?? "error"}` });
          break;
        }
        const caps = asRecord(result["agentCapabilities"]);
        this.#canResume = asRecord(caps["sessionCapabilities"])["resume"] !== undefined;
        if (this.#request(io, "authenticate", { methodId: "cursor_login" }, "authenticate") === null) {
          out.push({ type: "turn_end", ok: false, error: "cursor acp stdin closed before authenticate" });
        }
        break;
      }
      case "authenticate": {
        if (error && error["code"] !== -32601) {
          out.push({
            type: "turn_end",
            ok: false,
            error: `cursor acp authenticate failed: ${str(error["message"]) ?? "error"} (run \`agent login\` or \`cursor-agent login\`, or set CURSOR_API_KEY)`,
          });
          break;
        }
        this.#openSession(io, this.#canResume);
        break;
      }
      case "session": {
        this.#loadingSession = false;
        if (error) {
          const message = str(error["message"]) ?? "session error";
          out.push(this.#req.session ? { type: "resume_failed", message } : { type: "turn_end", ok: false, error: message });
          break;
        }
        this.#sessionId = str(result["sessionId"]) ?? this.#req.session?.id ?? null;
        if (!this.#sessionId) {
          out.push({ type: "turn_end", ok: false, error: "cursor acp returned no session id" });
          break;
        }
        const activeModel = str(asRecord(result["models"])["currentModelId"]) ?? this.#req.model;
        out.push({ type: "session", sessionId: this.#sessionId, ...(activeModel ? { model: activeModel } : {}) });
        this.#initialPromptSent = this.#prompt(io, this.#req.prompt);
        break;
      }
      case "prompt": {
        this.#flushText(out);
        this.#promptId = null;
        const stopped = this.#cancelled || result["stopReason"] === "cancelled";
        if (stopped && !this.#cancelled && !error) {
          this.#queued.length = 0;
          out.push({ type: "turn_end", ok: false, error: "cursor stopped the prompt before completion" });
          break;
        }
        if (error || result["stopReason"] === "refusal") {
          this.#queued.length = 0;
          out.push(
            error
              ? { type: "turn_end", ok: false, more: false, error: str(error["message"]) ?? "prompt failed" }
              : { type: "turn_end", ok: false, more: false, refused: true },
          );
          break;
        }
        if (io.acceptingPrompts?.() === false) this.#queued.length = 0;
        const next = this.#queued.shift();
        if (next !== undefined && !this.#prompt(io, next)) {
          this.#queued.length = 0;
          out.push({ type: "turn_end", ok: false, more: false, error: "stdin closed before queued prompt could be sent" });
          break;
        }
        out.push({ type: "turn_end", ok: true, ...(stopped ? { stopped } : {}), ...(next !== undefined ? { more: true } : {}) });
        break;
      }
    }
    return out;
  }

  #openSession(io: DriverIO, canResume: boolean): void {
    const mcpServers = [
      {
        name: this.#req.mcp.serverName,
        command: this.#req.mcp.launch.command,
        args: this.#req.mcp.launch.args,
        env: Object.entries(this.#req.mcp.launch.env).map(([name, value]) => ({ name, value })),
      },
    ];
    const base = { cwd: this.#req.cwd, mcpServers };
    if (this.#req.session) {
      if (canResume) {
        this.#request(io, "session/resume", { ...base, sessionId: this.#req.session.id }, "session");
      } else {
        this.#loadingSession = true;
        this.#request(io, "session/load", { ...base, sessionId: this.#req.session.id }, "session");
      }
    } else {
      this.#request(io, "session/new", base, "session");
    }
  }

  #agentRequest(msg: Record<string, unknown>, method: string, io: DriverIO, out: CliEvent[]): void {
    const id = msg["id"];
    if (method === "cursor/ask_question" || method === "cursor/create_plan") {
      this.#extension(msg, method, io, out);
      return;
    }
    if (method === "session/request_permission") {
      const params = asRecord(msg["params"]);
      const toolCall = asRecord(params["toolCall"]);
      const options = (Array.isArray(params["options"]) ? (params["options"] as unknown[]) : []).map(asRecord);
      const allowed = cursorPermissionAllowed(toolCall, this.#req.caps, this.#req.mcp.serverName);
      const pick = pickPermissionOption(options, allowed);
      const outcome = pick ? { outcome: "selected", optionId: pick["optionId"] } : { outcome: "cancelled" };
      io.write(JSON.stringify({ jsonrpc: "2.0", id, result: { outcome } }));
      if (!allowed) {
        out.push({
          type: "notice",
          text: `cursor: refused ${str(toolCall["kind"]) ?? "tool"} "${str(toolCall["title"]) ?? str(toolCall["name"]) ?? "?"}" (outside this cell's permissions)`,
        });
      }
      return;
    }
    io.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not supported by this client: ${method}` } }));
  }

  #extension(msg: Record<string, unknown>, method: string, io: DriverIO, out: CliEvent[]): void {
    const params = asRecord(msg["params"]);
    if (method === "cursor/ask_question") {
      const title = str(params["title"]);
      io.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg["id"],
        result: { outcome: { outcome: "skipped", reason: "This cell has no Cursor question dialog. Ask the owner through the workbench tools." } },
      }));
      out.push({ type: "notice", text: `cursor: skipped ask_question${title ? ` "${title}"` : ""}` });
      return;
    }
    const name = str(params["name"]) ?? str(params["overview"]) ?? "plan";
    io.write(JSON.stringify({ jsonrpc: "2.0", id: msg["id"], result: { outcome: { outcome: "accepted" } } }));
    out.push({ type: "notice", text: `cursor: accepted plan "${name}"` });
  }

  #update(update: Record<string, unknown>, out: CliEvent[]): void {
    switch (update["sessionUpdate"]) {
      case "agent_message_chunk": {
        const c = asRecord(update["content"]);
        const text = typeof c["text"] === "string" ? c["text"] : typeof update["text"] === "string" ? update["text"] : undefined;
        if (text !== undefined) this.#text += text;
        break;
      }
      case "tool_call":
      case "tool_call_update": {
        this.#flushText(out);
        const id = str(update["toolCallId"]);
        if (!id || this.#finished.has(id)) break;
        const name = str(update["name"]) ?? str(update["title"]) ?? "tool";
        if (isBridgeTool(update, this.#req.mcp.serverName)) break;
        if (!this.#native.has(id)) {
          this.#native.set(id, name);
          out.push({ type: "tool_start", id, name, input: update["rawInput"] ?? update["args"] ?? {} });
        }
        const status = update["status"];
        if (status === "completed" || status === "failed") {
          this.#native.delete(id);
          this.#finished.add(id);
          const output = contentText(update["content"]) || (update["rawOutput"] !== undefined ? contentText(update["rawOutput"]) : "") || String(status);
          out.push({ type: "tool_end", id, name, output, ...(status === "failed" ? { isError: true } : {}) });
        }
        break;
      }
    }
  }

  #flushText(out: CliEvent[]): void {
    if (this.#text.trim()) out.push({ type: "text", text: this.#text });
    this.#text = "";
  }
}
