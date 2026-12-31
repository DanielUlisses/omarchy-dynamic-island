import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { IslandServer } from "../src/server.js";
import { agentApprovals } from "../src/shellSettings.js";
import { SessionStore } from "../src/store/sessionStore.js";

const HOOK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli", "island-hook.js");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "island-approvals-"));
const servers: IslandServer[] = [];
after(() => { for (const s of servers) s.close(); fs.rmSync(dir, { recursive: true, force: true }); });

async function setup(name: string, entry: Record<string, unknown>) {
  const socket = path.join(dir, name + ".sock");
  const store = new SessionStore();
  const server = new IslandServer(socket, {
    store, agentApprovals: () => agentApprovals(entry), reportToHerdr: false,
    accounts: Object.assign(new EventEmitter(), { snapshot: () => ({}), secretaryPath: () => dir }),
    chat: Object.assign(new EventEmitter(), { snapshot: () => ({}) }),
    herdr: { available: false }, hub: { configured: false, snapshot: () => ({}) },
  } as never);
  servers.push(server);
  assert.ok(await server.listen());
  /** Runs the real hook the way Claude Code does; what it printed. */
  const hook = (event: Record<string, unknown>) => new Promise<string>((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, OMARCHY_ISLAND_SOCKET: socket };
    delete env.ISLAND_HOOK_DISABLE;
    const p = spawn(process.execPath, [HOOK], { env, stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    p.stdout.on("data", (c) => { out += String(c); });
    p.on("error", reject);
    p.on("close", () => resolve(out));
    p.stdin.end(JSON.stringify({ session_id: "s1", cwd: "/x/app", ...event }));
  });
  return { store, hook };
}

const ASK = { hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "make deploy" } };

test("local agents' requests stay on their own screen by default", async () => {
  const { store, hook } = await setup("off", {});
  let cards = 0;
  store.on("change", () => { cards += store.approvals().length; });
  // Nothing printed is "no opinion": Claude Code goes on to ask by itself.
  assert.equal(await hook(ASK), "");
  assert.equal(await hook({ ...ASK, tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Which?", options: [{ label: "A" }] }] } }), "");
  assert.equal(cards, 0);
  // Island Chat's own requests (Local, Secretary) still get their card.
  const { id, decision } = store.requestApproval({ source: "chat", sessionId: "island-local", agent: "pi", project: "Local", herdrPane: "", tool: "Bash", input: { command: "ls" } });
  assert.equal(store.approvals()[0].id, id);
  store.decide(id, { kind: "allow" });
  assert.deepEqual(await decision, { kind: "allow" });
});

test("agentApprovals brings them to the island", async () => {
  const { store, hook } = await setup("on", { agentApprovals: true });
  store.on("change", () => { const a = store.approvals()[0]; if (a) setImmediate(() => store.decide(a.id, { kind: "allow" })); });
  assert.equal(JSON.parse(await hook(ASK)).hookSpecificOutput.decision.behavior, "allow");
});
