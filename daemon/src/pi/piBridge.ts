// The bridge to pi, the offline assistant (omarchy-overrides/pi). It runs the
// same launcher as the terminal drop-down, `pi-local rpc`, so the island gets
// the same model, tools, checks and guard, and never talks to Ollama itself.
//
// pi's RPC is JSON lines on stdin and stdout, split on "\n" only
// (/usr/lib/pi-coding-agent/docs/rpc.md). One question at a time:
//
//   prompt ->                      the question
//   <- message_end (first-look)    what the harness checked before the model started
//   <- message_update, tool_*      the answer and its tool calls
//   <- extension_ui_request        the guard or the ask tool; it waits for our answer
//   <- agent_settled               done. Not agent_end: the harness may send the
//                                  answer back to be corrected in between.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { asObject, asString, isNum, LineSplitter } from "../protocol.js";
import { verdictsIn, type Verdict } from "./verdict.js";

export interface PiApproval {
  /** pi's tool name, "Bash" for its shell. */
  tool: string;
  /** Exactly what it wants to do, in full. */
  detail: string;
  /** Why the guard asks: "It runs as root". */
  reason: string;
  /** The guard can remember a yes for the rest of the session. */
  canRemember: boolean;
}

/** What one question produces. Dialogs get a signal that fires when nobody waits for them any more. */
export interface PiHandlers {
  /** A line on what it is busy with, "" when the answer is coming in. */
  status(text: string): void;
  /** The whole answer so far; a corrected one replaces the one before. */
  answer(text: string): void;
  warning(text: string): void;
  verdicts(found: Verdict[]): void;
  toolStart(id: string, name: string, args: Record<string, unknown>): void;
  toolEnd(id: string, status: "done" | "error" | "denied"): void;
  approve(req: PiApproval, signal: AbortSignal): Promise<"once" | "always" | "no" | null>;
  choose(question: string, options: string[], signal: AbortSignal): Promise<string | null>;
  type(question: string, signal: AbortSignal): Promise<string | null>;
}

type Rec = Record<string, unknown>;

interface Run {
  id: string;
  on: PiHandlers;
  /** The text of the message coming in. */
  text: string;
  /** Tool calls that have started and not ended. */
  tools: Map<string, { name: string; args: Rec }>;
  denied: Set<string>;
  /** Notices, which are the whole answer to a slash command. */
  notices: string[];
  accepted: boolean;
  error: string;
  finish: (error?: string) => void;
}

const YES = /^(yes|allow)\b/i;
const NO = /^(no|deny|block)\b/i;
const REMEMBER = /\b(session|always)\b/i;

/** Text of a message or tool result: a string, or a list of content blocks. */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(asObject).filter((b) => b?.type === "text").map((b) => asString(b!.text)).join("\n");
}

/** A guard's dialog ("It runs as root:\n\n  sudo x\n\nAllow?") as its reason and what it wants to do. */
export function readGuard(title: string): { reason: string; what: string } {
  const m = /^([^\n]+?):?\n\n([\s\S]+?)(?:\n\nAllow\?)?\s*$/.exec(title.trim());
  return m ? { reason: m[1], what: m[2].replace(/^ {2}/, "").trimEnd() } : { reason: "", what: title.trim() };
}

/** The launcher: the island's `localAgent` setting, else pi-local on the PATH or in ~/.local/bin. "" when there is none. */
export function findLauncher(setting: unknown, env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME || os.homedir();
  const usable = (f: string) => { try { fs.accessSync(f, fs.constants.X_OK); return fs.statSync(f).isFile(); } catch { return false; } };
  const set = typeof setting === "string" ? setting.trim().replace(/^~(?=\/)/, home) : "";
  if (set) return usable(set) ? set : "";
  const dirs = [...(env.PATH ?? "").split(":"), path.join(home, ".local/bin")];
  return dirs.filter(Boolean).map((d) => path.join(d, "pi-local")).find(usable) ?? "";
}

/** The daemon's service has a short PATH; the harness's checks and Omarchy's commands must be found too. */
function piEnv(launcher: string): NodeJS.ProcessEnv {
  const home = process.env.HOME || os.homedir();
  const dirs = (process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin").split(":");
  for (const d of [path.join(home, ".local/bin"), path.dirname(launcher), "/usr/share/omarchy/bin", path.join(home, ".local/share/mise/shims")])
    if (!dirs.includes(d) && fs.existsSync(d)) dirs.push(d);
  return { ...process.env, PATH: dirs.filter(Boolean).join(":") };
}

export interface PiBridgeOptions {
  launcher: () => string;
  /** How long pi may take to accept a question, its start included. */
  acceptMs?: number;
  /** How long a stopped answer may take to end before pi is closed. */
  stopMs?: number;
}

export class PiBridge {
  private child: ChildProcessWithoutNullStreams | null = null;
  private run: Run | null = null;
  private dialogs = new Map<string, AbortController>();
  private stderr = "";
  private nextId = 1;

  constructor(private readonly opts: PiBridgeOptions) {}

  get available(): boolean { return this.opts.launcher() !== ""; }

  /** Asks one question; resolves when pi has settled. `signal` stops the answer. */
  async ask(message: string, on: PiHandlers, signal?: AbortSignal): Promise<void> {
    if (this.run) throw new Error("still answering");
    if (signal?.aborted) return;
    const fresh = !this.child;
    if (fresh) { on.status("Starting pi"); this.start(); }
    const id = `ask-${this.nextId++}`;
    let stopTimer: NodeJS.Timeout | undefined;
    const acceptTimer = setTimeout(() => {
      if (this.run?.id === id && !this.run.accepted) this.lose("pi did not take the question in time");
    }, this.opts.acceptMs ?? 40_000);
    const onStop = () => {
      // Stop first, then let go of the dialogs: a refused tool must not start another turn.
      this.send({ type: "abort" });
      this.dropDialogs();
      stopTimer = setTimeout(() => { if (this.run?.id === id) this.lose(""); }, this.opts.stopMs ?? 5000);
    };
    try {
      await new Promise<void>((resolve, reject) => {
        this.run = {
          id, on, text: "", tools: new Map(), denied: new Set(), notices: [], accepted: false, error: "",
          finish: (error) => {
            this.run = null;
            this.dropDialogs();
            if (error) reject(new Error(error)); else resolve();
          },
        };
        signal?.addEventListener("abort", onStop, { once: true });
        if (!fresh) on.status("Looking");
        this.send({ id, type: "prompt", message });
      });
    } finally {
      clearTimeout(acceptTimer);
      clearTimeout(stopTimer);
      signal?.removeEventListener("abort", onStop);
    }
  }

  /** Ends pi, and with it the conversation; the next question starts a new one. */
  close(): void {
    const child = this.child;
    this.child = null;
    if (child) {
      child.stdin.end();
      const kill = setTimeout(() => child.kill("SIGKILL"), 5000);
      kill.unref();
      child.once("exit", () => clearTimeout(kill));
      child.kill("SIGTERM");
    }
    this.run?.finish();
  }

  private lose(error: string): void {
    const run = this.run;
    this.run = null;
    this.close();
    run?.finish(error);
  }

  private start(): void {
    const launcher = this.opts.launcher();
    if (!launcher) throw new Error("the local assistant is not here: pi-local was not found (localAgent in the island's settings)");
    const child = spawn(launcher, ["rpc"], { env: piEnv(launcher), stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    this.stderr = "";
    const gone = (why: string) => {
      if (this.child !== child) return;
      this.child = null;
      const said = this.stderr.trim().split("\n").at(-1) ?? "";
      this.run?.finish(said ? `${why}: ${said.slice(0, 300)}` : why);
    };
    const split = new LineSplitter((line) => { if (this.child === child) this.take(line); });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (c: string) => split.push(c));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c: string) => { this.stderr = (this.stderr + c).slice(-4000); });
    child.stdin.on("error", () => undefined); // it says so through "close"
    child.on("error", (e) => gone(`pi did not start (${e.message})`));
    child.on("close", () => gone("pi stopped"));
  }

  private send(record: Rec): void {
    if (this.child?.stdin.writable) this.child.stdin.write(JSON.stringify(record) + "\n");
  }

  private take(line: string): void {
    let r: Rec | null;
    try { r = asObject(JSON.parse(line)); } catch { return; }
    if (!r) return;
    if (r.type === "extension_ui_request") { void this.dialog(r); return; }
    const run = this.run;
    if (!run) return;
    switch (r.type) {
      case "response":
        if (r.id !== run.id) return;
        run.accepted = true;
        if (r.success !== true) run.finish(asString(r.error, "pi refused the question"));
        // A slash command: done already, and no agent_settled will follow.
        else if (asObject(r.data)?.disposition === "handled") {
          run.on.answer(run.notices.join("\n") || "Done.");
          run.finish();
        }
        return;
      case "message_start":
        if (asObject(r.message)?.role === "assistant") run.text = "";
        return;
      case "message_update": {
        const ev = asObject(r.assistantMessageEvent);
        if (ev?.type !== "text_delta") return;
        run.text += asString(ev.delta);
        if (run.text.trim()) { run.on.status(""); run.on.answer(run.text); }
        return;
      }
      case "message_end": this.messageEnd(run, asObject(r.message) ?? {}); return;
      case "tool_execution_start": {
        const id = asString(r.toolCallId), name = asString(r.toolName), args = asObject(r.args) ?? {};
        run.tools.set(id, { name, args });
        run.on.toolStart(id, name, args);
        return;
      }
      case "tool_execution_end": {
        const id = asString(r.toolCallId), tool = run.tools.get(id);
        run.tools.delete(id);
        run.on.toolEnd(id, run.denied.has(id) ? "denied" : r.isError === true ? "error" : "done");
        const found = r.isError === true ? [] : verdictsIn(textOf(asObject(r.result)?.content), asString(tool?.args.command) || tool?.name);
        if (found.length) run.on.verdicts(found);
        if (run.tools.size === 0) run.on.status("Thinking");
        return;
      }
      case "compaction_start": run.on.status("Making room in the conversation"); return;
      case "auto_retry_start": run.on.status("Trying again"); return;
      case "extension_error":
        // The guard and the checks are extensions: never hide that one broke.
        run.on.warning(`A part of the harness failed (${path.basename(path.dirname(asString(r.extensionPath)))}): ${asString(r.error)}`);
        return;
      case "agent_settled":
        for (const id of run.tools.keys()) run.on.toolEnd(id, "error");
        run.finish(r.aborted === true ? "" : run.error);
        return;
      default: return;
    }
  }

  private messageEnd(run: Run, m: Rec): void {
    if (m.role === "assistant") {
      const text = textOf(m.content);
      if (text.trim()) run.on.answer(text);
      const wrong = asString(m.errorMessage) || "the model gave an error";
      run.error = m.stopReason !== "error" ? ""
        : /ECONNREFUSED|connection error|unable to connect/i.test(wrong) ? "the local model does not answer: is Ollama running?" : wrong;
    } else if (m.customType === "first-look") {
      const found = verdictsIn(textOf(m.content));
      if (found.length) run.on.verdicts(found);
      run.on.status("Thinking");
    }
  }

  private dropDialogs(): void {
    for (const c of this.dialogs.values()) c.abort();
    this.dialogs.clear();
  }

  /** The guard, the ask tool and notices. A dialog nobody can answer is cancelled, which the guard takes as a no. */
  private async dialog(r: Rec): Promise<void> {
    const id = asString(r.id), method = asString(r.method), run = this.run, child = this.child;
    if (method === "notify") {
      const text = asString(r.message).trim();
      if (!run || !text) return;
      if (r.notifyType === "warning" || r.notifyType === "error") run.on.warning(text);
      else { run.notices.push(text); run.on.status(text.split("\n")[0]); }
      return;
    }
    if (!["select", "confirm", "input", "editor"].includes(method)) return;
    const gone = new AbortController();
    this.dialogs.set(id, gone);
    const timer = isNum(r.timeout) ? setTimeout(() => gone.abort(), r.timeout) : undefined;
    let reply: Rec = { cancelled: true };
    try {
      if (run) reply = await this.answerDialog(run, method, r, gone.signal);
    } catch { /* cancelled */ }
    clearTimeout(timer);
    this.dialogs.delete(id);
    // An answer must only reach the pi that asked.
    if (this.child === child) this.send({ type: "extension_ui_response", id, ...reply });
  }

  private async answerDialog(run: Run, method: string, r: Rec, signal: AbortSignal): Promise<Rec> {
    const cancelled = { cancelled: true };
    const title = asString(r.title);
    const typed = (v: string | null): Rec => (v === null ? cancelled : { value: v });
    if (method === "input" || method === "editor") return typed(await run.on.type(title, signal));
    if (method === "confirm") {
      const d = await run.on.approve({ tool: "pi", detail: asString(r.message) || title, reason: title, canRemember: false }, signal);
      return d === null ? cancelled : { confirmed: d !== "no" };
    }
    const options = Array.isArray(r.options) ? r.options.filter((o): o is string => typeof o === "string") : [];
    const once = options.find((o) => YES.test(o) && !REMEMBER.test(o));
    const no = options.find((o) => NO.test(o));
    // Only a dialog that is nothing but yes and no is a permission; anything else is asked as it is.
    if (!once || !no || !options.every((o) => YES.test(o) || NO.test(o))) return typed(await run.on.choose(title, options, signal));

    const { reason, what } = readGuard(title);
    const always = options.find((o) => YES.test(o) && REMEMBER.test(o));
    const call = [...run.tools].reverse().find(([, t]) => {
      const key = asString(t.args.command) || asString(t.args.path);
      return key !== "" && what.includes(key.trim());
    });
    const name = call?.[1].name ?? "";
    // A write is allowed for what it writes, not only for where.
    const body = ["content", "newText"].map((k) => asString(call?.[1].args[k])).find((v) => v)
      ?? (Array.isArray(call?.[1].args.edits) ? JSON.stringify(call![1].args.edits, null, 2) : "");
    const d = await run.on.approve({
      tool: name === "bash" ? "Bash" : name || "pi", detail: body ? `${what}\n\n${body}` : what, reason, canRemember: always !== undefined,
    }, signal);
    if (d === "no" && call) run.denied.add(call[0]);
    if (d === null) return cancelled;
    return { value: d === "no" ? no : d === "always" && always ? always : once };
  }
}
