import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import type { CliEngine } from "@ng/protocol";
import { cliEnvironment, detectCli, OPENCODE_MIN_VERSION, resolveCliBin } from "./env";
import { openCodeConfigEnv, openCodeIsolation } from "./adapters/opencode-config";
import { spawnCli } from "./process";

/**
 * The models a CLI agent offers, asked from the CLI itself — never a list kept in this repository: the catalogue and
 * the model a vendor considers its best change with every CLI release and with the owner's account.
 *
 * - Claude Code: the `initialize` control request of its stream-json mode answers with `models[]` (the first entry is
 *   its "default (recommended)" alias with the model it resolves to).
 * - Codex: `codex debug models` prints the catalogue as JSON, with a `priority` (1 = shown first).
 * - Antigravity: `agy models` prints `id<TAB>label` lines; the reasoning effort is part of the id
 *   (`gemini-4-carbon-high`), so the variants of one family are folded into one model with efforts.
 * - OpenCode: the private server's model API supplies provider IDs and native variant IDs without a prompt.
 * - Cursor: `cursor-agent models` (fallback `--list-models`) prints `id - label` lines; reasoning effort variants
 *   (`gpt-5.2-codex-high`) are folded into their base family and re-expanded at launch.
 */

export interface CliModelInfo {
  /** What the owner selects (Claude: alias or full name; Codex: slug; Antigravity: the family id without effort). */
  id: string;
  label: string;
  description?: string;
  /** Reasoning efforts this model offers, weakest first; empty when the model has no such setting. */
  efforts: string[];
}

export interface CliModelChoice {
  model: string;
  effort?: string;
}

export interface CliModelCatalog {
  engine: CliEngine;
  models: CliModelInfo[];
  /** The CLI's own first choice at the effort `preferredEffort` picks; null when the list is empty. */
  recommended: CliModelChoice | null;
  /**
   * The lighter choice for fast-tier work, derived from this same list by `recommendFast`; null when the list is empty.
   * `listCliModels` always fills it; a catalogue built elsewhere may leave it out (read it with `fastRecommendation`).
   */
  recommendedFast?: CliModelChoice | null;
  fetchedAt: number;
}

const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;
const rank = (e: string) => {
  const i = (EFFORT_ORDER as readonly string[]).indexOf(e.toLowerCase());
  return i === -1 ? EFFORT_ORDER.length : i;
};
export const sortEfforts = (efforts: readonly string[]) => [...new Set(efforts.map((e) => e.toLowerCase()))].sort((a, b) => rank(a) - rank(b));

/**
 * The effort used when the owner did not pick one: "xhigh" where the model offers it, otherwise the strongest it
 * offers below that. The levels above xhigh ("max", "ultra") are for the owner to choose deliberately.
 */
export function preferredEffort(efforts: readonly string[]): string | undefined {
  const sorted = [...new Set(efforts)].sort((a, b) => rank(a) - rank(b));
  if (sorted.length === 0) return undefined;
  const cap = rank("xhigh");
  const active = sorted.filter((e) => rank(e) !== rank("none"));
  const within = active.filter((e) => rank(e) <= cap);
  return within.at(-1) ?? active[0] ?? sorted[0];
}

const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);

function recommend(models: readonly CliModelInfo[], preferredId?: string): CliModelChoice | null {
  const m = (preferredId ? models.find((x) => x.id === preferredId) : undefined) ?? models[0];
  if (!m) return null;
  const effort = preferredEffort(m.efforts);
  return effort ? { model: m.id, effort } : { model: m.id };
}

/**
 * Words vendors put in the names of their light, quick models — the only heuristic here; no model id is kept. Matched
 * against the id and label the CLI gave, as a whole word: "gemini" is not "mini", "minimal" is not "mini".
 */
const LIGHT_WORDS = ["mini", "flash", "haiku", "lite", "nano", "fast", "small", "spark"] as const;
const LIGHT_NAME = new RegExp(`(?<![a-z])(?:${LIGHT_WORDS.join("|")})(?![a-z])`, "i");
const isLight = (m: CliModelInfo) => LIGHT_NAME.test(m.id) || LIGHT_NAME.test(m.label);

/** A moderate effort for quick work: "medium", else "low", else the weakest offered; undefined when none is offered. */
function moderateEffort(efforts: readonly string[]): string | undefined {
  const offered = (e: string) => efforts.find((x) => x.toLowerCase() === e);
  return offered("medium") ?? offered("low") ?? [...efforts].sort((a, b) => rank(a) - rank(b))[0];
}

/**
 * The fast tier's automatic choice, from the list the CLI gave: the first model whose name marks it as the vendor's
 * light line, at a moderate effort; without one, the recommended model at a moderate effort (the same choice as
 * `recommended` when that model has no effort setting). Null when there is nothing to choose from.
 */
export function recommendFast(models: readonly CliModelInfo[], recommended: CliModelChoice | null): CliModelChoice | null {
  const light = models.find(isLight);
  if (light) {
    const effort = moderateEffort(light.efforts);
    return effort ? { model: light.id, effort } : { model: light.id };
  }
  if (!recommended) return null;
  const info = models.find((m) => m.id === recommended.model);
  // Nothing to lower (no effort setting, or an unlisted model whose efforts are unknown): the recommendation as it is.
  if (!info || info.efforts.length === 0) return recommended;
  return { model: recommended.model, effort: moderateEffort(info.efforts)! };
}

type ParsedModels = { models: CliModelInfo[]; recommended: CliModelChoice | null; recommendedFast: CliModelChoice | null };

/** Both automatic choices for a parsed list, so every engine's catalogue carries them. */
function parsed(models: CliModelInfo[], preferredId?: string): ParsedModels {
  const recommended = recommend(models, preferredId);
  return { models, recommended, recommendedFast: recommendFast(models, recommended) };
}

/** A catalogue's fast-tier choice; derived from its list when the catalogue does not carry one. */
export function fastRecommendation(catalog: Pick<CliModelCatalog, "models" | "recommended" | "recommendedFast">): CliModelChoice | null {
  return catalog.recommendedFast !== undefined ? catalog.recommendedFast : recommendFast(catalog.models, catalog.recommended);
}

/** Claude Code `initialize` control response → models. The "default" alias is not listed; it names the recommendation. */
export function parseClaudeModels(response: unknown): ParsedModels {
  const raw = Array.isArray(asRecord(response)["models"]) ? (asRecord(response)["models"] as unknown[]).map(asRecord) : [];
  const models: CliModelInfo[] = [];
  let defaultResolved: string | undefined;
  const resolvedOf = new Map<string, string>();
  for (const m of raw) {
    const id = str(m["value"]);
    if (!id) continue;
    const resolved = str(m["resolvedModel"]) ?? id;
    if (id === "default") {
      defaultResolved = resolved;
      continue;
    }
    resolvedOf.set(id, resolved);
    const description = str(m["description"]);
    models.push({
      id,
      label: str(m["displayName"]) ?? id,
      ...(description ? { description } : {}),
      efforts: sortEfforts(Array.isArray(m["supportedEffortLevels"]) ? (m["supportedEffortLevels"] as unknown[]).filter((e): e is string => typeof e === "string") : []),
    });
  }
  const preferred = defaultResolved ? models.find((m) => resolvedOf.get(m.id) === defaultResolved)?.id : undefined;
  return parsed(models, preferred);
}

/** `codex debug models` JSON → the listed models in the catalogue's own order (priority 1 first). */
export function parseCodexModels(json: unknown): ParsedModels {
  const root = asRecord(json);
  const raw = (Array.isArray(root["models"]) ? (root["models"] as unknown[]) : Array.isArray(json) ? (json as unknown[]) : []).map(asRecord);
  const listed = raw
    .filter((m) => str(m["slug"]) && (m["visibility"] === undefined || m["visibility"] === "list"))
    .sort((a, b) => (typeof a["priority"] === "number" ? a["priority"] : Infinity) - (typeof b["priority"] === "number" ? b["priority"] : Infinity));
  const models = listed.map((m): CliModelInfo => {
    const description = str(m["description"]);
    const levels = Array.isArray(m["supported_reasoning_levels"]) ? (m["supported_reasoning_levels"] as unknown[]) : [];
    return {
      id: str(m["slug"])!,
      label: str(m["display_name"]) ?? str(m["slug"])!,
      ...(description ? { description } : {}),
      efforts: sortEfforts(levels.map((l) => (typeof l === "string" ? l : str(asRecord(l)["effort"]))).filter((e): e is string => Boolean(e))),
    };
  });
  return parsed(models);
}

const AGY_EFFORT_LABEL = /^(.*\S)\s*\((minimal|low|medium|high|xhigh|max|ultra)\)$/i;

/**
 * `agy models` text → models, in the order families first appear. `gemini-4-carbon-high  Gemini 4 Carbon (High)` and
 * its siblings become one model `gemini-4-carbon` with efforts; an entry without an effort stays as it is.
 */
export function parseAgyModels(text: string): ParsedModels {
  const models: CliModelInfo[] = [];
  const byId = new Map<string, CliModelInfo>();
  for (const line of text.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab <= 0) continue; // progress lines ("Fetching available models...") have no tab
    const rawId = line.slice(0, tab).trim();
    const label = line.slice(tab + 1).trim();
    if (!rawId || !label || /\s/.test(rawId)) continue;
    const m = AGY_EFFORT_LABEL.exec(label);
    const effort = m?.[2]?.toLowerCase();
    const family = effort && rawId.toLowerCase().endsWith(`-${effort}`) ? rawId.slice(0, -(effort.length + 1)) : null;
    if (m && effort && family) {
      let info = byId.get(family);
      if (!info) {
        info = { id: family, label: m[1]!, efforts: [] };
        byId.set(family, info);
        models.push(info);
      }
      info.efforts = sortEfforts([...info.efforts, effort]);
    } else if (!byId.has(rawId)) {
      const info: CliModelInfo = { id: rawId, label, efforts: [] };
      byId.set(rawId, info);
      models.push(info);
    }
  }
  return parsed(models);
}

const ANSI_ESCAPE = /\x1b\[[0-9;]*[a-zA-Z]/g;
const CURSOR_STATUS_TAG = /\s*\((?:(?:current|default)(?:\s*,\s*(?:current|default))*)\)\s*$/i;
const CURSOR_EFFORT_SUFFIX = /^(.+)-(minimal|low|medium|high|xhigh|max|ultra)$/i;
const CURSOR_PAREN_EFFORT = /^(.*\S)\s*\((minimal|low|medium|extra[-\s]+high|xhigh|high|max|ultra)\)$/i;
const CURSOR_WORD_EFFORT = /^(.*?\S)\s+(extra[-\s]+high|xhigh|minimal|low|medium|high|max|ultra)$/i;

function normalizeEffortToken(token: string): string {
  const lower = token.toLowerCase().replace(/\s+/g, "-");
  return lower === "extra-high" ? "xhigh" : lower;
}

interface RawCursorEntry {
  rawId: string;
  label: string;
  description?: string;
  isCurrent: boolean;
  isDefault: boolean;
}

function parseRawCursorEntries(text: string): RawCursorEntry[] {
  const clean = text.replace(ANSI_ESCAPE, "").trim();
  if (!clean) return [];
  if (clean.startsWith("{") || clean.startsWith("[")) {
    try {
      const json: unknown = JSON.parse(clean);
      const root = asRecord(json);
      const arr = Array.isArray(json)
        ? (json as unknown[])
        : Array.isArray(root["items"])
          ? (root["items"] as unknown[])
          : Array.isArray(root["models"])
            ? (root["models"] as unknown[])
            : [];
      const entries: RawCursorEntry[] = [];
      for (const item of arr.map(asRecord)) {
        const rawId = str(item["id"]) ?? str(item["slug"]) ?? str(item["value"]);
        if (!rawId || /\s/.test(rawId)) continue;
        const rawLabel = str(item["displayName"]) ?? str(item["display_name"]) ?? str(item["label"]) ?? rawId;
        const description = str(item["description"]);
        entries.push({
          rawId,
          label: rawLabel.replace(CURSOR_STATUS_TAG, "").trim() || rawId,
          ...(description ? { description } : {}),
          isCurrent: item["current"] === true || /\bcurrent\b/i.test(rawLabel),
          isDefault: item["default"] === true || item["isDefault"] === true || /\bdefault\b/i.test(rawLabel),
        });
      }
      return entries;
    } catch {
      // Fall through to line-by-line text parsing.
    }
  }

  const entries: RawCursorEntry[] = [];
  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^(available models|use a model with|tip:|loading|fetching)/i.test(line)) continue;

    let rawId = "";
    let rest = "";
    let description: string | undefined;

    const tab = line.indexOf("\t");
    if (tab > 0) {
      rawId = line.slice(0, tab).trim();
      rest = line.slice(tab + 1).trim();
    } else {
      const dash = /^([a-zA-Z0-9._:-]+)\s+-\s+(.+)$/.exec(line);
      if (dash) {
        rawId = dash[1]!;
        rest = dash[2]!.trim();
      } else {
        const bullet = /^[-*•]\s+([a-zA-Z0-9._:-]+)(?:\s+\((.+)\))?$/.exec(line);
        if (!bullet) continue;
        rawId = bullet[1]!;
        const note = bullet[2]?.trim();
        rest = note ? `${rawId} (${note})` : rawId;
        if (note && !/^(current|default)(\s*,\s*(current|default))*$/i.test(note)) {
          description = note;
        }
      }
    }

    if (!rawId || /\s/.test(rawId) || !rest) continue;
    const tagMatch = CURSOR_STATUS_TAG.exec(rest);
    const tagText = tagMatch?.[0] ?? "";
    const isCurrent = /\bcurrent\b/i.test(tagText);
    const isDefault = /\bdefault\b/i.test(tagText) || /\bdefault router\b/i.test(rest);
    let label = rest.replace(CURSOR_STATUS_TAG, "").trim() || rawId;
    if (description && label === `${rawId} (${description})`) {
      label = rawId;
    }
    entries.push({
      rawId,
      label,
      ...(description ? { description } : {}),
      isCurrent,
      isDefault,
    });
  }
  return entries;
}

/**
 * `cursor-agent models` / `cursor-agent --list-models` output → models.
 * Folds `<family>-<effort>` variants into one family with `efforts` when parenthesized or paired with siblings,
 * keeps `auto` selectable, and recommends the active/default concrete model (or the first concrete model).
 */
export function parseCursorModels(text: string): ParsedModels {
  const entries = parseRawCursorEntries(text);
  if (entries.length === 0) return parsed([]);

  const familyCounts = new Map<string, number>();
  const rawIds = new Set(entries.map((e) => e.rawId.toLowerCase()));
  for (const e of entries) {
    const sm = CURSOR_EFFORT_SUFFIX.exec(e.rawId);
    if (!sm) continue;
    const family = sm[1]!.toLowerCase();
    familyCounts.set(family, (familyCounts.get(family) ?? (rawIds.has(family) ? 1 : 0)) + 1);
  }

  const models: CliModelInfo[] = [];
  const byId = new Map<string, CliModelInfo>();
  let currentConcrete: string | undefined;
  let defaultConcrete: string | undefined;

  for (const e of entries) {
    const sm = CURSOR_EFFORT_SUFFIX.exec(e.rawId);
    const suffixEffort = sm?.[2]?.toLowerCase();
    const family = sm?.[1];
    const pm = CURSOR_PAREN_EFFORT.exec(e.label);
    const wm = !pm ? CURSOR_WORD_EFFORT.exec(e.label) : null;
    const labelEffort = pm ? normalizeEffortToken(pm[2]!) : wm ? normalizeEffortToken(wm[2]!) : undefined;
    const canFold =
      Boolean(family && suffixEffort && labelEffort === suffixEffort) &&
      Boolean(pm || (wm && (familyCounts.get(family!.toLowerCase()) ?? 0) >= 2));

    const targetId = canFold ? family! : e.rawId;
    const targetLabel = canFold ? (pm?.[1] ?? wm?.[1] ?? e.label) : e.label;

    let info = byId.get(targetId);
    if (!info) {
      info = {
        id: targetId,
        label: targetLabel,
        ...(e.description ? { description: e.description } : {}),
        efforts: [],
      };
      byId.set(targetId, info);
      models.push(info);
    } else if (!canFold && e.rawId === targetId) {
      info.label = targetLabel;
      if (e.description && !info.description) info.description = e.description;
    }
    if (canFold && suffixEffort) {
      info.efforts = sortEfforts([...info.efforts, suffixEffort]);
    }
    if (targetId.toLowerCase() !== "auto") {
      if (e.isCurrent && !currentConcrete) currentConcrete = targetId;
      if (e.isDefault && !defaultConcrete) defaultConcrete = targetId;
    }
  }

  const preferred = currentConcrete ?? defaultConcrete ?? models.find((m) => m.id.toLowerCase() !== "auto")?.id ?? models[0]?.id;
  return parsed(models, preferred);
}

/**
 * A choice as the CLI is launched with it. Antigravity and Cursor have no separate `--effort` flag — the effort is the
 * model id's suffix.
 */
export function launchChoice(engine: CliEngine, choice: CliModelChoice): { model: string; effort: string | undefined } {
  if (engine === "agy" || engine === "cursor") {
    return { model: choice.effort ? `${choice.model}-${choice.effort}` : choice.model, effort: undefined };
  }
  return { model: choice.model, effort: choice.effort };
}

export interface ListCliModelsOptions {
  bin?: string;
  /** Base environment (default process.env); filtered like a cell's CLI process. */
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  /** How long a Claude Code process that has answered may take to exit on its own before it is killed. */
  exitGraceMs?: number;
  now?: () => number;
}

function run(bin: string, args: string[], env: Record<string, string>, timeoutMs: number, cwd = tmpdir()): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { env, cwd, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${bin} ${args.join(" ")} failed: ${String(stderr || err.message).trim().slice(0, 300)}`));
      else resolve(stdout);
    });
  });
}

/**
 * One `initialize` control request to a throw-away Claude Code process; nothing is sent to a model.
 *
 * Once it has answered, the process is let go (stdin closed) and killed only if it is still running `exitGraceMs`
 * later. Never kill it outright: a Claude Code process that starts with an expired access token refreshes the owner's
 * login in its first seconds, and the refresh token is single-use. Killed after the server rotated it but before the
 * new pair was saved, the process leaves only the spent token on disk and the owner's next session says
 * "Login expired · Please run /login".
 */
function claudeInitialize(bin: string, env: Record<string, string>, timeoutMs: number, exitGraceMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"], { env, cwd: tmpdir(), stdio: ["pipe", "pipe", "pipe"] });
    let buf = "";
    let err = "";
    let done = false;
    const running = () => child.exitCode === null && child.signalCode === null;
    const letGo = () => {
      child.stdin.end();
      const term = setTimeout(() => running() && child.kill("SIGTERM"), exitGraceMs);
      const kill = setTimeout(() => running() && child.kill("SIGKILL"), exitGraceMs + 5_000);
      term.unref?.();
      kill.unref?.();
      child.once("exit", () => {
        clearTimeout(term);
        clearTimeout(kill);
      });
    };
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      letGo();
      fn();
    };
    const timer = setTimeout(() => finish(() => reject(new Error(`${bin} did not answer the model list request within ${timeoutMs}ms`))), timeoutMs);
    child.on("error", (e) => finish(() => reject(e)));
    child.on("exit", () => finish(() => reject(new Error(`${bin} exited before answering the model list request: ${err.trim().slice(0, 300)}`))));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString();
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg: Record<string, unknown>;
        try {
          msg = asRecord(JSON.parse(line));
        } catch {
          continue;
        }
        if (msg["type"] !== "control_response") continue;
        const outer = asRecord(msg["response"]);
        if (outer["subtype"] === "error") return finish(() => reject(new Error(`${bin}: ${str(outer["error"]) ?? "model list request refused"}`)));
        const inner = asRecord(outer["response"]);
        return finish(() => resolve(Object.keys(inner).length ? inner : outer));
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.write(`${JSON.stringify({ type: "control_request", request_id: "ng-models", request: { subtype: "initialize" } })}\n`);
  });
}

const OPENCODE_ID = /^[\w.-]+\/[^\s#]+$/;
const FLAGSHIP_NAME = /(?:^|[\W_])(?:opus|pro|large|frontier|gpt)(?:[\W_]|$)/i;
const isFree = (m: CliModelInfo) => /-free$/i.test(m.id);

function openCodeParsed(models: CliModelInfo[]): ParsedModels {
  // Rank only available models: prefer full-size models and known flagship lines, not a static model ID.
  const strength = (m: CliModelInfo) => Number(!isLight(m)) * 4 + Number(!isFree(m)) * 2 + Number(FLAGSHIP_NAME.test(m.id));
  const strong = [...models].sort((a, b) => strength(b) - strength(a))[0];
  const recommended = recommend(models, strong?.id);
  const fast = [...models].sort((a, b) => Number(isFree(b)) - Number(isFree(a)));
  return { models, recommended, recommendedFast: recommendFast(fast, recommended) };
}

/** OpenCode `GET /api/model` JSON, or the ID-only fallback from `opencode models --standalone`. */
export function parseOpenCodeModels(value: unknown): ParsedModels {
  const models = new Map<string, CliModelInfo>();
  if (typeof value === "string") {
    for (const line of value.split("\n")) {
      const id = line.trim();
      if (OPENCODE_ID.test(id)) models.set(id, { id, label: id, efforts: [] });
    }
  } else {
    const entries = asRecord(value)["data"];
    for (const entry of Array.isArray(entries) ? entries : []) {
      const m = asRecord(entry);
      const provider = str(m["providerID"]);
      const model = str(m["id"]);
      if (!provider || !model || m["enabled"] === false) continue;
      const id = `${provider}/${model}`;
      if (!OPENCODE_ID.test(id)) continue;
      const variants = m["variants"];
      const ids = Array.isArray(variants) ? variants.map((v) => str(asRecord(v)["id"])).filter((v): v is string => Boolean(v)) : [];
      models.set(id, { id, label: str(m["name"]) ?? id, efforts: [...new Set(ids)].sort((a, b) => rank(a) - rank(b)) });
    }
  }
  const entries = [...models.values()];
  const providerOf = (model: CliModelInfo) => model.id.split("/", 1)[0]!;
  const multiProvider = new Set(entries.map(providerOf)).size > 1;
  const counts = new Map<string, number>();
  const qualified = (model: CliModelInfo) => `${model.label} (${providerOf(model)})`;
  for (const model of entries) {
    const name = qualified(model);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  for (const model of entries) {
    if (model.label === model.id) continue; // CLI fallback IDs already name their provider.
    const name = qualified(model);
    if ((counts.get(name) ?? 0) > 1) model.label += ` (${model.id})`;
    else if (multiProvider) model.label = name;
  }
  return openCodeParsed(entries);
}

/** Wait for OpenCode to assemble the location's authenticated catalogue, ignoring other locations and event types. */
async function waitForOpenCodeModels(stream: ReadableStream<Uint8Array>, cwd: string): Promise<boolean> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return false;
      pending += decoder.decode(value, { stream: true });
      let separator: RegExpExecArray | null;
      while ((separator = /\r?\n\r?\n/.exec(pending)) !== null) {
        const event = pending.slice(0, separator.index);
        pending = pending.slice(separator.index + separator[0].length);
        const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
        if (!data) continue;
        let packet: Record<string, unknown>;
        try { packet = asRecord(JSON.parse(data)); } catch { continue; }
        if ((packet["type"] === "model.updated" || packet["type"] === "plugin.updated") &&
            asRecord(packet["location"])["directory"] === cwd) return true;
      }
    }
  } catch {
    return false;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

async function openCodeMetadata(bin: string, env: Record<string, string>, cwd: string, timeoutMs: number): Promise<ParsedModels | null> {
  const password = randomUUID();
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(timeoutMs)]);
  let listening!: (url: string) => void;
  const address = new Promise<string>((resolve) => { listening = resolve; });
  const proc = spawnCli([bin, "serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd, env: { ...env, OPENCODE_PASSWORD: password },
    onLine(line) {
      const url = /^server listening on (http:\/\/127\.0\.0\.1:\d+)\s*$/.exec(line)?.[1];
      if (url) listening(url);
    },
  });
  proc.endInput();
  try {
    const url = await Promise.race([
      address,
      proc.exited.then(() => null),
      delay(timeoutMs, null, { signal, ref: false }).catch(() => null),
    ]);
    if (!url) return null;
    const route = new URL("/api/model", url);
    route.searchParams.set("location[directory]", cwd);
    const headers = { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` };
    const request = { headers, signal, redirect: "error" } as const;
    const events = await fetch(new URL("/api/event", url), { ...request, headers: { ...headers, Accept: "text/event-stream" } });
    if (events.ok && events.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream") && events.body) {
      const settled = waitForOpenCodeModels(events.body, cwd);
      // Start loading this location only after subscribing; a nonempty first snapshot can lack the owner's login.
      const initial = await fetch(route, request);
      await initial.body?.cancel();
      if (!initial.ok || !await settled) return null;
      const snapshot = await fetch(route, request);
      if (!snapshot.ok) return null;
      const list = parseOpenCodeModels(await snapshot.json());
      return list.models.length > 0 ? list : null;
    }

    // Older or partial API implementations without SSE still support the model snapshot.
    await events.body?.cancel();
    while (!signal.aborted && proc.child.exitCode === null && proc.child.signalCode === null) {
      const res = await fetch(route, request);
      if (!res.ok) return null;
      const list = parseOpenCodeModels(await res.json());
      if (list.models.length > 0) return list;
      await delay(150, undefined, { signal });
    }
    return null;
  } catch {
    return null;
  } finally {
    abort.abort();
    await proc.kill(3_000);
    await proc.exited;
  }
}

async function openCodeModels(bin: string, env: Record<string, string>, timeoutMs: number): Promise<ParsedModels> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ng-opencode-models-")));
  const file = join(dir, "opencode.json");
  const deadline = Date.now() + timeoutMs;
  try {
    writeFileSync(file, JSON.stringify({ policies: openCodeIsolation() }), { mode: 0o600 });
    const isolated = { ...env, ...openCodeConfigEnv(file, dir, env), OPENCODE_DISABLE_MODELS_FETCH: "1" };
    const list = await openCodeMetadata(bin, isolated, dir, Math.min(10_000, timeoutMs));
    return list ?? parseOpenCodeModels(await run(bin, ["models", "--standalone"], isolated, Math.max(1, deadline - Date.now()), dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runCursorModels(bin: string, env: Record<string, string>, timeoutMs: number): Promise<string> {
  try {
    return await run(bin, ["models"], env, timeoutMs);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/unknown (command|option)|unrecognized|invalid subcommand/i.test(msg)) {
      return run(bin, ["--list-models"], env, timeoutMs);
    }
    throw err;
  }
}

/** Ask the CLI for its models. Rejects when the CLI cannot be run or answers nothing usable. */
export async function listCliModels(engine: CliEngine, opts: ListCliModelsOptions = {}): Promise<CliModelCatalog> {
  const bin = resolveCliBin(engine, opts);
  if (engine === "opencode" && !detectCli(engine, { bin, env: opts.env })) {
    throw new Error(`OpenCode ${OPENCODE_MIN_VERSION} or newer is required ("${bin}" does not report a supported version)`);
  }
  const env = cliEnvironment(opts.env ?? process.env, { engine });
  const timeoutMs = opts.timeoutMs ?? 45_000;
  let list: ParsedModels;
  if (engine === "claude") list = parseClaudeModels(await claudeInitialize(bin, env, timeoutMs, opts.exitGraceMs ?? 10_000));
  else if (engine === "codex") list = parseCodexModels(JSON.parse(await run(bin, ["debug", "models"], env, timeoutMs)));
  else if (engine === "agy") list = parseAgyModels(await run(bin, ["models"], env, timeoutMs));
  else if (engine === "opencode") list = await openCodeModels(bin, env, timeoutMs);
  else if (engine === "cursor") list = parseCursorModels(await runCursorModels(bin, env, timeoutMs));
  else throw new Error(`Unknown CLI engine: ${engine satisfies never}`);
  if (list.models.length === 0) throw new Error(`${bin} listed no models`);
  return { engine, ...list, fetchedAt: (opts.now ?? Date.now)() };
}
