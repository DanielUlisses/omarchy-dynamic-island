// herdr (https://herdr.dev): the terminal multiplexer coding agents can run
// in. Wraps the CLI calls the island and Island Chat need: report an agent's
// state, focus or read a pane, type into it, open a new tab.

import { execFile } from "node:child_process";

const PANE_RE = /^[A-Za-z0-9_-]{1,32}:[A-Za-z0-9_-]{1,32}$/;
const MACHINE_RE = /^[A-Za-z0-9_-]{1,64}$/;

export const validPane = (p: string): boolean => PANE_RE.test(p);
export const validMachine = (m: string): boolean => m === "" || MACHINE_RE.test(m);

interface RunResult { code: number; stdout: string; stderr: string }

function run(cmd: string, args: string[], timeoutMs: number, input?: string): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      const missing = (err as NodeJS.ErrnoException | null)?.code === "ENOENT";
      const code = err ? (typeof (err as NodeJS.ErrnoException).code === "number" ? Number((err as NodeJS.ErrnoException).code) : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: missing ? `${cmd} is not installed` : String(stderr) });
    });
    if (input !== undefined) { child.stdin?.end(input); }
  });
}

export class HerdrBridge {
  private base(machine: string): string[] {
    if (!validMachine(machine)) throw new Error("bad machine id");
    return machine ? ["--machine", machine] : [];
  }

  private async herdr(machine: string, args: string[], timeoutMs = 10000): Promise<RunResult> {
    return run("herdr", [...this.base(machine), ...args], timeoutMs);
  }

  /** Tell herdr what an agent in one of its panes is doing (pane.report_agent). */
  async reportAgent(pane: string, agent: string, state: "idle" | "working" | "blocked" | "unknown", message = "", machine = ""): Promise<void> {
    if (!validPane(pane)) return;
    const args = ["pane", "report-agent", pane, "--source", "custom:omarchy-island", "--agent", agent || "claude", "--state", state];
    if (message) args.push("--message", message.slice(0, 200));
    await this.herdr(machine, args).catch(() => undefined);
  }

  async focus(pane: string, machine = ""): Promise<boolean> {
    if (!validPane(pane)) return false;
    return (await this.herdr(machine, ["agent", "focus", pane])).code === 0;
  }

  async read(pane: string, lines = 120, machine = ""): Promise<string> {
    if (!validPane(pane)) throw new Error("bad pane id");
    const n = Math.max(10, Math.min(400, Math.round(lines)));
    const r = await this.herdr(machine, ["pane", "read", pane, "--source", "recent-unwrapped", "--lines", String(n)]);
    if (r.code !== 0) throw new Error(r.stderr.trim() || "herdr pane read failed");
    try {
      const parsed = JSON.parse(r.stdout);
      const text = parsed?.result?.read?.text ?? parsed?.result?.text;
      if (typeof text === "string") return text;
    } catch { /* plain text */ }
    return r.stdout;
  }

  /** Types `text` into a pane, then Enter when `submit`. */
  async sendInput(pane: string, text: string, submit: boolean, machine = ""): Promise<void> {
    if (!validPane(pane)) throw new Error("bad pane id");
    const r = await this.herdr(machine, ["pane", "send-text", pane, text]);
    if (r.code !== 0) throw new Error(r.stderr.trim() || "herdr pane send-text failed");
    if (submit) await this.herdr(machine, ["pane", "send-keys", pane, "Enter"]);
  }

  /**
   * A new herdr tab in `cwd` with `env`, running `command` in its first pane.
   * Returns the new pane id.
   */
  async spawn(opts: { cwd: string; label: string; env: Record<string, string>; command: string; machine?: string; focus?: boolean }): Promise<string> {
    const machine = opts.machine ?? "";
    const args = ["tab", "create", "--cwd", opts.cwd, "--label", opts.label.slice(0, 40)];
    for (const [k, v] of Object.entries(opts.env)) {
      if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(k)) throw new Error(`bad env name ${k}`);
      args.push("--env", `${k}=${v}`);
    }
    args.push(opts.focus === false ? "--no-focus" : "--focus");
    const r = await this.herdr(machine, args);
    if (r.code !== 0) throw new Error(r.stderr.trim() || "herdr tab create failed");
    let pane = "";
    try {
      const res = JSON.parse(r.stdout)?.result ?? {};
      pane = String(res.root_pane?.pane_id ?? res.tab?.root_pane?.pane_id ?? res.pane?.pane_id ?? "");
    } catch { /* fall through */ }
    if (!validPane(pane)) throw new Error("herdr did not say which pane it opened");
    if (opts.command) {
      const ran = await this.herdr(machine, ["pane", "run", pane, opts.command]);
      if (ran.code !== 0) throw new Error(ran.stderr.trim() || "herdr pane run failed");
    }
    return pane;
  }
}
