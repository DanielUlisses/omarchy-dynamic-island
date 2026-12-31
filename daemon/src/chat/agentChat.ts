// Island Chat: a conversation with an agent from the island itself, on any of
// the configured accounts.
//
// - A Claude subscription profile runs through the Claude Agent SDK, which is
//   Claude Code as a library, signed in through that profile's
//   CLAUDE_CONFIG_DIR. The Secretary workspace is the same thing started in
//   the secretary repo, so its CLAUDE.md and skills apply.
// - An Anthropic API profile runs a Messages API tool loop with its key.
// - An Ollama profile talks to the local Ollama server, with the same tools when
//   the model supports them (Qwen3 does) and plain conversation when it doesn't.
// - The Local workspace needs no account: it asks pi, the offline assistant,
//   with its own tools, checks and guard (pi/piBridge.ts).
//
// The other back ends get the island's own tools (tools.ts). Anything that
// changes something asks first, on the same approval card hook sessions use.

import Anthropic from "@anthropic-ai/sdk";
import { createSdkMcpServer, query, tool as sdkTool, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalConfigDir, type AccountManager, type Profile } from "../accounts/accountManager.js";
import type { HerdrBridge } from "../herdr/herdrBridge.js";
import type { PiBridge, PiHandlers } from "../pi/piBridge.js";
import type { Verdict } from "../pi/verdict.js";
import { asObject, asString, type Decision } from "../protocol.js";
import type { SessionStore } from "../store/sessionStore.js";
import { jsonSchema, parseArgs, TOOLS, toolByName, type ToolContext } from "./tools.js";

/** What Hub mode asks. Nothing provides it since the island let go of tk-hub, so the mode is never offered. */
interface HubAsk { configured: boolean; ask(question: string, followUp: number | null, abort?: AbortSignal): Promise<{ id: number | null; answer: string; error: string }> }

/** Island (its own tools), Secretary (the secretary repo), Hub (questions for tk-hub), Local (pi, offline). */
export type Workspace = "island" | "secretary" | "hub" | "local";
export const isWorkspace = (v: unknown): v is Workspace => v === "island" || v === "secretary" || v === "hub" || v === "local";

export interface ChatTool { id: string; name: string; summary: string; status: "running" | "done" | "error" | "denied" }

export interface ChatMessage {
  id: number;
  role: "user" | "assistant" | "error";
  text: string;
  tools: ChatTool[];
  attachments: string[];
  /** Local: what the harness's checks found. */
  verdicts?: Verdict[];
  /** Local: why the answer should not be trusted as it is. */
  warning?: string;
}

const MAX_ATTACH_TEXT = 200 * 1024;
const MAX_ATTACH_IMAGE = 5 * 1024 * 1024;
const IMAGE_TYPES: Record<string, "image/png" | "image/jpeg" | "image/gif" | "image/webp"> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
};
/** Models that take the server-side refusal fallback ("default" form). */
const FALLBACK_MODELS = ["claude-opus-5-6", "claude-sonnet-5-6", "claude-opus-5-5", "claude-sonnet-5-5", "claude-opus-5", "claude-fable-5-1"];

const ISLAND_PROMPT =
  "You are the Omarchy desktop assistant, living in the Dynamic Island at the top of the user's screen. " +
  "You can see the coding agents running in herdr panes on their machines and the Claude Code sessions reporting to the island, " +
  "read their terminals and the diffs they made, type into their panes, open new panes, and apply git patches. " +
  "You can list and read files on this computer, and run shell commands after the user allows them. " +
  "You can also read the meetings the user transcribed on this machine (summaries and transcripts). " +
  "Use your tools for anything about the user's files, agents or meetings instead of guessing or telling the user to run a command. " +
  "Keep answers short: they show in a small panel. Look before you act, and say what you are about to change.";

type ApiBlock = Anthropic.Beta.BetaContentBlockParam;

/** A dropped file or screen capture as Messages API content, or a note when it can't be sent. */
export function attachmentBlocks(files: string[]): { blocks: ApiBlock[]; names: string[] } {
  const blocks: ApiBlock[] = [];
  const names: string[] = [];
  for (const raw of files) {
    const file = raw.replace(/^file:\/\//, "");
    const name = path.basename(file);
    let stat: fs.Stats;
    try { stat = fs.statSync(file); } catch { continue; }
    if (!stat.isFile()) continue;
    names.push(name);
    const type = IMAGE_TYPES[path.extname(file).toLowerCase()];
    if (type) {
      if (stat.size > MAX_ATTACH_IMAGE) { blocks.push({ type: "text", text: `[${name}: image too large to attach]` }); continue; }
      blocks.push({ type: "image", source: { type: "base64", media_type: type, data: fs.readFileSync(file).toString("base64") } });
    } else if (path.extname(file).toLowerCase() === ".pdf" && stat.size < 20 * 1024 * 1024) {
      blocks.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: fs.readFileSync(file).toString("base64") } });
    } else {
      const buf = fs.readFileSync(file);
      if (buf.subarray(0, 8000).includes(0)) { blocks.push({ type: "text", text: `[${name}: binary file, not attached]` }); continue; }
      const text = buf.subarray(0, MAX_ATTACH_TEXT).toString("utf8");
      blocks.push({ type: "text", text: `<file path="${file}">\n${text}${buf.length > MAX_ATTACH_TEXT ? "\n[…truncated]" : ""}\n</file>` });
    }
  }
  return { blocks, names };
}

export class AgentChat extends EventEmitter {
  messages: ChatMessage[] = [];
  busy = false;
  profileId = "";
  model = "";
  workspace: Workspace = "island";
  error = "";
  private nextId = 1;
  private abort: AbortController | null = null;
  private sdkSession = "";
  private apiHistory: Anthropic.Beta.BetaMessageParam[] = [];
  private ollamaHistory: { role: string; content: string; images?: string[]; tool_calls?: unknown[]; tool_name?: string }[] = [];
  /** What the conversation is bound to; changing any of these starts afresh. */
  private boundTo = "";
  /** Hub mode: the last question asked, so the next one follows it. */
  private lastAsk: number | null = null;
  /** Local: what pi is busy with, and the question it waits for a typed answer to. */
  private status = "";
  private asking: { question: string; answer: (text: string | null) => void } | null = null;

  constructor(private readonly ctx: ToolContext & { accounts: AccountManager; store: SessionStore; herdr: HerdrBridge; hub?: HubAsk; pi?: PiBridge }) {
    super();
    this.workspace = ctx.accounts.chatDefaults().workspace;
  }

  /** The chosen profile, else the default account, else the first Claude login. */
  private profile(): Profile | undefined {
    return this.ctx.accounts.profile(this.profileId) ?? this.ctx.accounts.active
      ?? this.ctx.accounts.file.profiles.find((p) => p.kind === "claude");
  }

  private changed(): void { this.emit("change"); }

  snapshot(): unknown {
    return {
      busy: this.busy, profileId: this.profileId, workspace: this.workspace, error: this.error,
      status: this.status, asking: this.asking?.question ?? "", local: { available: !!this.ctx.pi?.available },
      // No pick yet: the model the next message will use.
      model: this.model || (() => { const p = this.profile(); return p ? this.ctx.accounts.chatModelFor(p) : ""; })(),
      messages: this.messages.slice(-40),
    };
  }

  reset(): void {
    this.stop();
    this.ctx.pi?.close();
    this.messages = [];
    this.sdkSession = "";
    this.apiHistory = [];
    this.ollamaHistory = [];
    this.lastAsk = null;
    this.error = "";
    this.changed();
  }

  stop(): void {
    this.abort?.abort();
    this.abort = null;
  }

  /** A fresh chat starts on the configured defaults: default account, chatModel, chatWorkspace. A running conversation is left alone. */
  useDefaults(): void {
    if (this.busy || this.messages.length > 0) return;
    this.profileId = "";
    this.model = "";
    this.workspace = this.ctx.accounts.chatDefaults().workspace;
    this.changed();
  }

  configure(opts: { profileId?: string; model?: string; workspace?: Workspace }): void {
    if (opts.profileId !== undefined) this.profileId = opts.profileId;
    if (opts.model !== undefined) this.model = opts.model;
    if (opts.workspace !== undefined) this.workspace = opts.workspace;
    this.changed();
  }

  /**
   * Hub mode, a jump the island made itself (#07, a board, a page): the words
   * and what was opened, so the chat shows it.
   */
  note(text: string, answer: string): void {
    if (this.busy) return;
    this.messages.push({ id: this.nextId++, role: "user", text: text.slice(0, 300), tools: [], attachments: [] });
    this.messages.push({ id: this.nextId++, role: "assistant", text: answer.slice(0, 500), tools: [], attachments: [] });
    this.changed();
  }

  async send(text: string, files: string[]): Promise<void> {
    // pi asked something that is answered by typing.
    if (this.asking) return this.asking.answer(text);
    if (this.busy) throw new Error("still answering");
    if (this.workspace === "hub") return this.viaHub(text);
    if (this.workspace === "local") return this.viaLocal(text, files);
    const profile = this.profile();
    if (!profile) throw new Error("no account configured (accounts.json)");
    this.profileId = profile.id;
    if (!this.model) this.model = this.ctx.accounts.chatModelFor(profile);
    const binding = `${profile.id}|${this.workspace}`;
    if (binding !== this.boundTo) { this.sdkSession = ""; this.apiHistory = []; this.ollamaHistory = []; this.boundTo = binding; }

    const { blocks, names } = attachmentBlocks(files);
    this.messages.push({ id: this.nextId++, role: "user", text, tools: [], attachments: names });
    const reply: ChatMessage = { id: this.nextId++, role: "assistant", text: "", tools: [], attachments: [] };
    this.messages.push(reply);
    this.busy = true;
    this.error = "";
    this.abort = new AbortController();
    this.changed();
    try {
      if (profile.kind === "claude" || (this.workspace === "secretary" && profile.kind === "anthropic-api")) await this.viaAgentSdk(profile, text, blocks, reply);
      else if (profile.kind === "anthropic-api") await this.viaApi(profile, text, blocks, reply);
      else if (profile.kind === "ollama") await this.viaOllama(profile, text, files, reply);
      else throw new Error(`${profile.label} can't chat (only Claude, Anthropic API and Ollama accounts can)`);
    } catch (e) {
      if (!this.abort?.signal.aborted) {
        this.error = e instanceof Anthropic.APIError ? `API error ${e.status}: ${e.message}` : String((e as Error).message ?? e);
        this.messages.push({ id: this.nextId++, role: "error", text: this.error, tools: [], attachments: [] });
      }
    } finally {
      this.busy = false;
      this.abort = null;
      if (!reply.text && reply.tools.length === 0) this.messages = this.messages.filter((m) => m !== reply);
      this.changed();
    }
  }

  // ---- Hub mode: POST /api/ask on tk-hub (read-only answers from the hub's data)

  private async viaHub(text: string): Promise<void> {
    if (this.boundTo !== "hub") { this.lastAsk = null; this.boundTo = "hub"; }
    this.messages.push({ id: this.nextId++, role: "user", text, tools: [], attachments: [] });
    this.busy = true;
    this.error = "";
    this.abort = new AbortController();
    this.changed();
    try {
      const hub = this.ctx.hub;
      if (!hub?.configured) throw new Error("the hub is not set up (hubUrl in the island's settings)");
      const r = await hub.ask(text, this.lastAsk, this.abort.signal);
      if (r.id !== null) this.lastAsk = r.id;
      if (!r.answer) throw new Error(r.error || "the hub gave no answer");
      this.messages.push({ id: this.nextId++, role: "assistant", text: r.answer, tools: [], attachments: [] });
    } catch (e) {
      if (!this.abort?.signal.aborted) {
        this.error = String((e as Error).message ?? e);
        this.messages.push({ id: this.nextId++, role: "error", text: this.error, tools: [], attachments: [] });
      }
    } finally {
      this.busy = false;
      this.abort = null;
      this.changed();
    }
  }

  // ---- Local: pi, the offline assistant, over its RPC mode

  private async viaLocal(text: string, files: string[]): Promise<void> {
    const pi = this.ctx.pi;
    // Another workspace talked in between: pi starts afresh too.
    if (this.boundTo !== "local") { pi?.close(); this.boundTo = "local"; }
    const paths = files.map((f) => f.replace(/^file:\/\//, ""));
    this.messages.push({ id: this.nextId++, role: "user", text, tools: [], attachments: paths.map((f) => path.basename(f)) });
    const newReply = (): ChatMessage => {
      const m: ChatMessage = { id: this.nextId++, role: "assistant", text: "", tools: [], attachments: [], verdicts: [], warning: "" };
      this.messages.push(m);
      return m;
    };
    const replies = [newReply()];
    const reply = () => replies[replies.length - 1];
    const abort = new AbortController();
    this.busy = true;
    this.error = "";
    this.abort = abort;
    this.changed();

    const tools = new Map<string, ChatTool>();
    const setStatus = (s: string) => { if (s !== this.status) { this.status = s; this.changed(); } };
    const on: PiHandlers = {
      status: setStatus,
      answer: (t) => { reply().text = t; this.changed(); },
      warning: (t) => { reply().warning = [reply().warning, t].filter(Boolean).join("\n"); this.changed(); },
      verdicts: (found) => {
        const have = replies.flatMap((r) => r.verdicts ?? []);
        reply().verdicts!.push(...found.filter((v) => !have.some((h) => h.check === v.check && h.line === v.line)));
        this.changed();
      },
      toolStart: (id, name, args) => { tools.set(id, this.toolStarted(reply(), id, name, args)); },
      toolEnd: (id, status) => { const t = tools.get(id); if (t) { t.status = status; this.changed(); } },
      approve: async (req, signal) => {
        const d = await this.card({
          tool: req.tool, input: {}, detail: req.detail, reason: req.reason || "The guard asks", canAlwaysAllow: req.canRemember,
        }, signal);
        if (!d) return null;
        return d.kind === "allow" ? "once" : d.kind === "always_allow" ? "always" : "no";
      },
      choose: async (question, options, signal) => {
        if (options.length === 0) return null;
        const d = await this.card({
          tool: "AskUserQuestion", canAlwaysAllow: false,
          input: { questions: [{ question: question || "Which one?", header: "Local asks", options: options.map((label) => ({ label })) }] },
        }, signal);
        const a = d?.kind === "answer" ? Object.values(d.answers)[0] : null;
        return typeof a === "string" ? a : null;
      },
      type: (question, signal) => new Promise((resolve) => {
        const done = (t: string | null) => {
          signal.removeEventListener("abort", withdrawn);
          this.asking = null;
          this.status = "Thinking";
          if (t !== null) {
            // The question and its answer read as a turn; pi goes on under them.
            if (!reply().text) reply().text = question;
            this.messages.push({ id: this.nextId++, role: "user", text: t, tools: [], attachments: [] });
            replies.push(newReply());
          }
          this.changed();
          resolve(t);
        };
        const withdrawn = () => done(null);
        if (signal.aborted) return resolve(null);
        signal.addEventListener("abort", withdrawn, { once: true });
        this.asking = { question: question || "Type your answer", answer: done };
        this.status = this.asking.question;
        this.changed();
      }),
    };
    try {
      if (!pi) throw new Error("the local assistant is not here");
      if (paths.some((f) => IMAGE_TYPES[path.extname(f).toLowerCase()])) throw new Error("Local can't look at pictures: its model reads text only");
      await pi.ask(paths.length ? `${text}\n\nFiles Daniel attached, read them when needed:\n${paths.map((f) => "- " + f).join("\n")}` : text, on, abort.signal);
    } catch (e) {
      if (!abort.signal.aborted) {
        this.error = String((e as Error).message ?? e);
        this.messages.push({ id: this.nextId++, role: "error", text: this.error, tools: [], attachments: [] });
      }
    } finally {
      this.busy = false;
      this.abort = null;
      this.status = "";
      this.messages = this.messages.filter((m) => !replies.includes(m) || m.text || m.tools.length || m.verdicts?.length || m.warning);
      this.changed();
    }
  }

  /** A card of pi's; withdrawn when nobody waits for it any more. */
  private async card(req: { tool: string; input: Record<string, unknown>; canAlwaysAllow: boolean; detail?: string; reason?: string }, signal: AbortSignal): Promise<Decision | null> {
    if (signal.aborted) return null;
    const { id, decision } = this.ctx.store.requestApproval({
      source: "chat", sessionId: "island-local", agent: "pi", project: "Local", herdrPane: "", ...req,
    });
    const withdraw = () => this.ctx.store.cancel(id);
    signal.addEventListener("abort", withdraw, { once: true });
    this.status = "Waiting for you";
    this.changed();
    const d = await decision;
    signal.removeEventListener("abort", withdraw);
    if (this.busy) { this.status = "Thinking"; this.changed(); }
    return d;
  }

  // ---- approvals for the chat's own tool calls

  private async approve(toolName: string, input: Record<string, unknown>): Promise<boolean> {
    const { id, decision } = this.ctx.store.requestApproval({
      source: "chat", sessionId: "island-chat", agent: "island", project: this.workspace === "secretary" ? "secretary" : "Island Chat",
      herdrPane: "", tool: toolName, input, canAlwaysAllow: true,
    });
    // Stopping the chat withdraws the card.
    this.abort?.signal.addEventListener("abort", () => this.ctx.store.cancel(id), { once: true });
    const d = await decision;
    return !!d && (d.kind === "allow" || d.kind === "always_allow");
  }

  private toolStarted(reply: ChatMessage, id: string, name: string, input: unknown): ChatTool {
    const t: ChatTool = { id, name: name.replace(/^mcp__island__/, ""), summary: summarize(input), status: "running" };
    reply.tools.push(t);
    this.changed();
    return t;
  }

  // ---- Claude Agent SDK (subscription accounts, Secretary)

  private async viaAgentSdk(profile: Profile, text: string, blocks: ApiBlock[], reply: ChatMessage): Promise<void> {
    const server = createSdkMcpServer({
      name: "island",
      version: "1.0.0",
      tools: TOOLS.map((t) => sdkTool(t.name, t.description, t.shape, async (args) => {
        try {
          return { content: [{ type: "text" as const, text: await t.run(args as Record<string, unknown>, this.ctx) }] };
        } catch (e) {
          return { content: [{ type: "text" as const, text: String((e as Error).message ?? e) }], isError: true };
        }
      })),
    });

    const env: Record<string, string | undefined> = { ...process.env, ISLAND_HOOK_DISABLE: "1" };
    const dir = profile.kind === "claude" ? canonicalConfigDir(profile.configDir) : "";
    if (dir) env.CLAUDE_CONFIG_DIR = dir; else delete env.CLAUDE_CONFIG_DIR;
    // An API account in the Secretary workspace: Claude Code on that key.
    if (profile.kind === "anthropic-api") env.ANTHROPIC_API_KEY = await this.ctx.accounts.apiKey(profile);

    const secretary = this.workspace === "secretary";
    const cwd = secretary ? this.ctx.accounts.secretaryPath() : os.homedir();
    if (secretary && !fs.existsSync(path.join(cwd, "CLAUDE.md")))
      throw new Error(`no secretary checkout at ${cwd} (set the Secretary folder on the island's Settings tab)`);
    // What the secretary's start.sh sets up: its platform, and its 1Password values resolved once.
    if (secretary) Object.assign(env, { SECRETARY_PLATFORM: "linux" }, await this.secretaryVars(cwd));

    const content: ApiBlock[] = [...blocks, { type: "text", text }];
    async function* prompt(): AsyncGenerator<SDKUserMessage> {
      yield { type: "user", message: { role: "user", content: content as never }, parent_tool_use_id: null };
    }

    const readOnly = new Set(TOOLS.filter((t) => t.readOnly).map((t) => "mcp__island__" + t.name));
    const q = query({
      prompt: prompt(),
      options: {
        cwd,
        env,
        model: this.model || undefined,
        abortController: this.abort ?? undefined,
        includePartialMessages: true,
        resume: this.sdkSession || undefined,
        mcpServers: { island: server },
        // Secretary is its repo: its CLAUDE.md, skills and settings. The plain
        // island chat starts clean, so no user hooks fire inside it.
        settingSources: secretary ? ["user", "project", "local"] : [],
        // Secretary runs in auto mode: the classifier approves or denies each
        // call, and only what it can't decide comes to the approval card.
        // Like start.sh: Sonnet at medium effort, with the Chrome tools (claude --chrome).
        ...(secretary ? { permissionMode: "auto" as const, effort: "medium" as const, extraArgs: { chrome: null } } : {}),
        systemPrompt: { type: "preset", preset: "claude_code", append: ISLAND_PROMPT },
        canUseTool: async (toolName, input) => {
          if (readOnly.has(toolName) || ["Read", "Glob", "Grep", "LS", "TodoWrite"].includes(toolName))
            return { behavior: "allow", updatedInput: input };
          return (await this.approve(toolName.replace(/^mcp__island__/, ""), input))
            ? { behavior: "allow", updatedInput: input }
            : { behavior: "deny", message: "The user declined this on the island." };
        },
      },
    });

    const running = new Map<string, ChatTool>();
    for await (const msg of q) {
      if (msg.type === "system" && "session_id" in msg && msg.session_id) this.sdkSession = msg.session_id;
      if (msg.type === "stream_event" && msg.parent_tool_use_id === null) {
        const ev = msg.event;
        if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") { reply.text += ev.delta.text; this.changed(); }
      } else if (msg.type === "assistant" && msg.parent_tool_use_id === null) {
        for (const b of msg.message.content) if (b.type === "tool_use") running.set(b.id, this.toolStarted(reply, b.id, b.name, b.input));
      } else if (msg.type === "user") {
        const blocksIn = Array.isArray(msg.message.content) ? msg.message.content : [];
        for (const b of blocksIn) {
          const o = asObject(b);
          if (o?.type !== "tool_result") continue;
          const t = running.get(asString(o.tool_use_id));
          if (t) { t.status = o.is_error ? "error" : "done"; this.changed(); }
        }
      } else if (msg.type === "rate_limit_event") {
        if (profile.kind === "claude") this.ctx.accounts.ingestSdkRateLimit(profile.id, msg.rate_limit_info);
      } else if (msg.type === "result") {
        this.sdkSession = msg.session_id || this.sdkSession;
        if (msg.subtype !== "success") throw new Error(`the agent stopped: ${msg.subtype}`);
        if (!reply.text && typeof msg.result === "string") reply.text = msg.result;
      }
    }
  }

  // ---- Secretary secrets

  /** secretary.env resolved by `op run`, kept for the daemon's life: one 1Password prompt, not one per message. */
  private secretaryCache: { vars: Record<string, string>; at: number } | null = null;

  private async secretaryVars(cwd: string): Promise<Record<string, string>> {
    const hit = this.secretaryCache;
    // A failed or declined attempt is not retried for five minutes.
    if (hit && (Object.keys(hit.vars).length > 0 || Date.now() - hit.at < 300_000)) return hit.vars;
    const file = path.join(cwd, "secretary.env");
    if (!fs.existsSync(file)) return {};
    const names = fs.readFileSync(file, "utf8").split("\n")
      .map((l) => /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(l)?.[1]).filter((n): n is string => !!n);
    const vars = await new Promise<Record<string, string>>((resolve) => {
      execFile("op", ["run", "--env-file", file, "--no-masking", "--", "env", "-0"],
        { cwd, timeout: 180_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
          if (err) return resolve({});
          const out: Record<string, string> = {};
          for (const kv of String(stdout).split("\0")) {
            const i = kv.indexOf("=");
            if (i > 0 && names.includes(kv.slice(0, i))) out[kv.slice(0, i)] = kv.slice(i + 1);
          }
          resolve(out);
        });
    });
    this.secretaryCache = { vars, at: Date.now() };
    return vars;
  }

  // ---- Messages API (API key accounts)

  private async viaApi(profile: Profile, text: string, blocks: ApiBlock[], reply: ChatMessage): Promise<void> {
    const client = new Anthropic({ apiKey: await this.ctx.accounts.apiKey(profile) });
    const model = this.model || "claude-opus-5-6";
    const tools: Anthropic.Beta.BetaTool[] = TOOLS.map((t) => ({
      name: t.name, description: t.description, input_schema: jsonSchema(t) as Anthropic.Beta.BetaTool.InputSchema,
    }));
    this.apiHistory.push({ role: "user", content: [...blocks, { type: "text", text }] });
    for (let turn = 0; turn < 20; turn++) {
      const fallback = FALLBACK_MODELS.includes(model);
      const stream = client.beta.messages.stream({
        model,
        max_tokens: 32000,
        system: ISLAND_PROMPT,
        thinking: { type: "adaptive" },
        tools,
        messages: this.apiHistory,
        ...(fallback ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
      }, { signal: this.abort?.signal });
      stream.on("text", (delta) => { reply.text += delta; this.changed(); });
      const message = await stream.finalMessage();
      this.apiHistory.push({ role: "assistant", content: message.content as Anthropic.Beta.BetaContentBlockParam[] });
      if (message.stop_reason === "refusal") throw new Error("Claude declined this request.");
      if (message.stop_reason === "pause_turn") continue;
      const uses = message.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
      if (uses.length === 0 || message.stop_reason === "end_turn") return;
      if (message.stop_reason === "max_tokens") throw new Error("the answer ran out of room");
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      for (const use of uses) {
        const t = toolByName(use.name);
        const shown = this.toolStarted(reply, use.id, use.name, use.input);
        const finish = (content: string, status: ChatTool["status"], isError = false) => {
          shown.status = status;
          results.push({ type: "tool_result", tool_use_id: use.id, content, ...(isError ? { is_error: true } : {}) });
          this.changed();
        };
        if (!t) { finish(`unknown tool ${use.name}`, "error", true); continue; }
        const parsed = parseArgs(t, use.input);
        if (!parsed.ok) { finish(`invalid input: ${parsed.error}`, "error", true); continue; }
        if (!t.readOnly && !(await this.approve(t.name, parsed.args))) { finish("The user declined this on the island.", "denied", true); continue; }
        try { finish(await t.run(parsed.args, this.ctx), "done"); } catch (e) { finish(String((e as Error).message ?? e), "error", true); }
      }
      this.apiHistory.push({ role: "user", content: results });
    }
  }

  // ---- Ollama (local models)

  private async viaOllama(profile: Profile, text: string, files: string[], reply: ChatMessage): Promise<void> {
    const base = (profile.baseUrl || "http://127.0.0.1:11434").replace(/\/+$/, "");
    const images = files.filter((f) => IMAGE_TYPES[path.extname(f).toLowerCase()])
      .map((f) => fs.readFileSync(f.replace(/^file:\/\//, "")).toString("base64"));
    const extra = attachmentBlocks(files.filter((f) => !IMAGE_TYPES[path.extname(f).toLowerCase()])).blocks
      .map((b) => (b.type === "text" ? b.text : "")).join("\n");
    this.ollamaHistory.push({ role: "user", content: extra ? `${extra}\n\n${text}` : text, ...(images.length ? { images } : {}) });
    let tools: unknown[] | undefined = TOOLS.map((t) => ({
      type: "function", function: { name: t.name, description: t.description, parameters: jsonSchema(t) },
    }));
    for (let turn = 0; turn < 12; turn++) {
      const res = await fetch(base + "/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: this.model, stream: true, tools, messages: [{ role: "system", content: ISLAND_PROMPT }, ...this.ollamaHistory] }),
        signal: this.abort?.signal,
      });
      if (res.status === 400 && tools) {
        // "does not support tools": talk without them rather than fail.
        const why = await res.text();
        if (!/tools/i.test(why)) throw new Error(`Ollama answered 400: ${why.slice(0, 200)}`);
        tools = undefined;
        continue;
      }
      if (!res.ok || !res.body) throw new Error(`Ollama answered ${res.status}`);
      const calls: { name: string; args: unknown }[] = [];
      let said = "";
      const decoder = new TextDecoder();
      let buf = "";
      const take = (line: string) => {
        let o: Record<string, unknown> | null;
        try { o = asObject(JSON.parse(line)); } catch { return; }
        if (o?.error) throw new Error(asString(o.error));
        const m = asObject(o?.message);
        const piece = asString(m?.content);
        if (piece) { said += piece; reply.text += piece; this.changed(); }
        if (Array.isArray(m?.tool_calls))
          for (const c of m.tool_calls) {
            const f = asObject(asObject(c)?.function);
            if (f) calls.push({ name: asString(f.name), args: f.arguments });
          }
      };
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buf += decoder.decode(chunk, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) { const line = buf.slice(0, nl); buf = buf.slice(nl + 1); take(line); }
      }
      if (buf.trim()) take(buf);
      if (calls.length === 0) { this.ollamaHistory.push({ role: "assistant", content: said }); return; }

      this.ollamaHistory.push({
        role: "assistant", content: said,
        tool_calls: calls.map((c) => ({ function: { name: c.name, arguments: c.args } })),
      });
      for (const [i, call] of calls.entries()) {
        const t = toolByName(call.name);
        const shown = this.toolStarted(reply, `ollama-${turn}-${i}`, call.name, call.args);
        const finish = (content: string, status: ChatTool["status"]) => {
          shown.status = status;
          this.ollamaHistory.push({ role: "tool", tool_name: call.name, content });
          this.changed();
        };
        if (!t) { finish(`unknown tool ${call.name}`, "error"); continue; }
        const parsed = parseArgs(t, call.args);
        if (!parsed.ok) { finish(`invalid input: ${parsed.error}`, "error"); continue; }
        if (!t.readOnly && !(await this.approve(t.name, parsed.args))) { finish("The user declined this on the island.", "denied"); continue; }
        try { finish(await t.run(parsed.args, this.ctx), "done"); } catch (e) { finish(String((e as Error).message ?? e), "error"); }
      }
    }
    throw new Error("the model kept calling tools without answering");
  }
}

function summarize(input: unknown): string {
  const o = asObject(input) ?? {};
  const s = ["command", "pane", "cwd", "repo", "session", "file_path", "path", "pattern", "query", "url", "question", "description"]
    .map((k) => asString(o[k])).find((v) => v) ?? "";
  return s.length > 80 ? s.slice(0, 79) + "…" : s;
}
