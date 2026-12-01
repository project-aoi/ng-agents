import type { CliAdapter } from "../types";
import { codexAdapter } from "./codex";
import { tomlValue } from "./util";

/** TraeX uses the same exec arguments, JSONL events and MCP tool names as Codex. */
export function traexAdapter(): CliAdapter {
  const adapter = codexAdapter();
  return {
    ...adapter,
    engine: "traex",
    defaultBin: "traex",
    createDriver: (req) => adapter.createDriver({
      ...req,
      // The manually registered external MCP server acts with the owner's rights, not this cell's.
      extraArgs: [...req.extraArgs, "-c", `mcp_servers.ng-desk={command=${tomlValue(req.mcp.launch.command)},enabled=false}`],
    }),
    describePermissions: (caps) => adapter.describePermissions(caps).replace(/^codex:/, "traex:"),
  };
}
