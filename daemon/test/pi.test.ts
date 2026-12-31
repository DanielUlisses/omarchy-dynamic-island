import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { AgentChat, type ChatMessage } from "../src/chat/agentChat.js";
import { findLauncher, PiBridge, readGuard } from "../src/pi/piBridge.js";
import { toneOf, verdictsIn } from "../src/pi/verdict.js";
import type { Decision } from "../src/protocol.js";
import { SessionStore, type Approval } from "../src/store/sessionStore.js";
import { islandModel } from "./islandModel.js";

const FAKE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "test", "fixtures", "fake-pi");
const open: PiBridge[] = [];
after(() => { for (const p of open) p.close(); });

interface Snap { busy: boolean; status: string; asking: string; error: string; local: { available: boolean } }

function setup(launcher = FAKE, more: { acceptMs?: number; stopMs?: number } = {}) {
  const store = new SessionStore();
  const pi = new PiBridge({ launcher: () => launcher, ...more });
  open.push(pi);
  const accounts = { chatDefaults: () => ({ workspace: "island", model: "" }), profile: () => undefined, active: undefined, file: { profiles: [] } };
  const chat = new AgentChat({ store, pi, accounts, herdr: {} } as never);
  chat.configure({ workspace: "local" });
  const statuses: string[] = [];
  chat.on("change", () => { const s = snap().status; if (s && s !== statuses.at(-1)) statuses.push(s); });
  const snap = () => chat.snapshot() as Snap;
  const last = (): ChatMessage => chat.messages.at(-1)!;
  /** Decides the next card. */
  const decide = (d: (a: Approval) => Decision) => new Promise<Approval>((done) => {
    const look = () => { const a = store.approvals()[0]; if (!a) return; store.off("change", look); setImmediate(() => { store.decide(a.id, d(a)); done(a); }); };
    store.on("change", look);
  });
  return { store, chat, statuses, snap, last, decide };
}

test("a question shows the check's verdict and streams the answer", async () => {
  const { chat, statuses, last, snap } = setup();
  assert.equal(snap().local.available, true);
  await chat.send("network", []);
  assert.deepEqual(statuses, ["Starting pi", "Checking first: net-check", "Thinking"]);
  // U+2028 is text, not the end of a record.
  assert.equal(last().text, "The router is silent.\u2028Restart it.");
  assert.deepEqual(last().verdicts, [{
    check: "net-check", line: "connected on wlan0, but the router (192.168.1.1) does not answer.", tone: "bad",
    details: "## Steps\n  1 card wlan0: connected\n  3 router: no answer",
  }]);
  assert.equal(chat.busy, false);
  assert.equal(snap().status, "");
});

test("the guard asks on the approval card, and only a yes runs the command", async () => {
  const { chat, last, decide } = setup();
  const cases: [Decision, string, string][] = [
    [{ kind: "deny" }, '{"type":"extension_ui_response","id":"ID","value":"No"}', "denied"],
    [{ kind: "allow" }, '{"type":"extension_ui_response","id":"ID","value":"Yes, once"}', "done"],
    [{ kind: "always_allow" }, '{"type":"extension_ui_response","id":"ID","value":"Yes, this exact one for the session"}', "done"],
  ];
  for (const [d, reply, status] of cases) {
    const card = decide(() => d);
    await chat.send("bash sudo ip link set eth0 up", []);
    const a = await card;
    assert.deepEqual([a.tool, a.detail, a.reason, a.canAlwaysAllow, a.agent], ["Bash", "sudo ip link set eth0 up", "It runs as root", true, "pi"]);
    assert.equal(last().text.replace(/ui-\d+/, "ID"), "answered " + reply);
    assert.equal(last().tools[0].status, status);
  }
});

test("a write is shown with what it writes", async () => {
  const { chat, decide } = setup();
  const card = decide(() => ({ kind: "deny" }));
  await chat.send("write", []);
  assert.equal((await card).detail, "write /etc/x\n\none\ntwo");
});

test("pi's own question is a question card, even with an option that starts with No", async () => {
  const { chat, last, decide } = setup();
  const card = decide((a) => ({ kind: "answer", answers: { [a.questions[0].question]: "No idea" } }));
  await chat.send("ask", []);
  assert.deepEqual((await card).questions[0].options.map((o) => o.label), ["Home", "No idea", "Something else (type it)"]);
  assert.match(last().text, /"value":"No idea"/);
});

test("an answer can be typed instead", async () => {
  const { chat, decide, snap } = setup();
  const done = chat.send("ask", []);
  await decide((a) => ({ kind: "answer", answers: { [a.questions[0].question]: "Something else (type it)" } }));
  while (!snap().asking) await new Promise((r) => setTimeout(r, 5));
  assert.equal(snap().asking, "Which network?");
  await chat.send("The boat", []);
  await done;
  assert.deepEqual(chat.messages.map((m) => [m.role, m.text.replace(/"id":"[^"]*",/, "")]), [
    ["user", "ask"], ["assistant", "Which network?"], ["user", "The boat"],
    ["assistant", 'answered {"type":"extension_ui_response","value":"The boat"}'],
  ]);
  assert.equal(snap().asking, "");
});

test("a corrected answer replaces the wrong one, and a warning stays with it", async () => {
  const { chat, last } = setup();
  await chat.send("corrected", []);
  assert.equal(chat.messages.length, 2);
  assert.equal(last().text, "Run uname.");
  assert.equal(last().warning, "Do not run this answer as it is");
});

test("a dialog that times out in pi takes its card away", async () => {
  const { chat, store, last } = setup();
  await chat.send("timed", []);
  assert.match(last().text, /"cancelled":true/);
  assert.equal(store.approvals().length, 0);
});

test("a slash command ends without a run", async () => {
  const { chat, last } = setup();
  await chat.send("/memories", []);
  assert.equal(last().text, "1. the printer is 10.0.0.9");
});

test("stopping withdraws the card and never says yes; pi stays for the next question", async () => {
  const { chat, store, last } = setup();
  const first = chat.send("bash sudo reboot", []);
  while (store.approvals().length === 0) await new Promise((r) => setTimeout(r, 5));
  chat.stop();
  await first;
  assert.equal(store.approvals().length, 0);
  assert.equal(chat.messages.some((m) => m.role === "error"), false);
  await chat.send("hello", []);
  assert.match(last().text, /pid \d+/);
});

test("an answer that does not stop is cut off", async () => {
  const { chat, last } = setup(FAKE, { stopMs: 50 });
  const p = chat.send("stuck", []);
  while (!last().text) await new Promise((r) => setTimeout(r, 5));
  chat.stop();
  await p;
  assert.equal(chat.busy, false);
  await chat.send("hello", []);
  assert.match(last().text, /pid \d+/);
});

test("the conversation keeps its pi; New starts another", async () => {
  const { chat, last } = setup();
  await chat.send("a", []);
  const pid = last().text;
  await chat.send("b", []);
  assert.equal(last().text, pid);
  chat.reset();
  await chat.send("c", []);
  assert.notEqual(last().text, pid);
});

test("what goes wrong is said", async () => {
  const { chat, snap } = setup(FAKE, { acceptMs: 400 });
  for (const [ask, error] of [
    ["refused", /^No model$/], ["crash", /pi stopped: extension not found/], ["model gone", /is Ollama running/], ["deaf", /did not take the question/],
  ] as const) {
    await chat.send(ask, []);
    assert.match(snap().error, error);
    assert.equal(chat.messages.at(-1)!.role, "error");
  }
  await chat.send("look", ["/tmp/a.png"]);
  assert.match(snap().error, /pictures/);
  const none = setup("");
  assert.equal(none.snap().local.available, false);
  await none.chat.send("hello", []);
  assert.match(none.snap().error, /pi-local was not found/);
});

test("the launcher: the setting, else the PATH, else ~/.local/bin", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "island-pi-"));
  try {
    const put = (dir: string) => { fs.mkdirSync(path.join(home, dir), { recursive: true }); const f = path.join(home, dir, "pi-local"); fs.writeFileSync(f, "#!/bin/sh\n", { mode: 0o755 }); return f; };
    const env = { HOME: home, PATH: path.join(home, "bin") };
    assert.equal(findLauncher("", env), "");
    const local = put(".local/bin");
    assert.equal(findLauncher(undefined, env), local);
    const onPath = put("bin");
    assert.equal(findLauncher("", env), onPath);
    const other = put("repo/bin");
    assert.equal(findLauncher("~/repo/bin/pi-local", env), other);
    // A wrong setting is not silently replaced by another pi.
    assert.equal(findLauncher("~/nope/pi-local", env), "");
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("a guard's dialog reads as a reason and the exact command", () => {
  assert.deepEqual(readGuard("It runs as root:\n\n  sudo a &&\n  sudo b\n\nAllow?"), { reason: "It runs as root", what: "sudo a &&\n  sudo b" });
  assert.deepEqual(readGuard("Clear session?"), { reason: "", what: "Clear session?" });
});

test("verdicts get their colour from their words, and green only when it is clear", () => {
  const tones: [string, string][] = [
    ["the network works now. No failure today.", "good"],
    ["10.0.0.9 (10.0.0.9) is reachable: 0% lost.", "good"],
    ["memory is fine (14604 of 31574 MB free); the CPU is not overloaded (load 2 on 22 cores); failed services (they do not slow it down): none.", "good"],
    ["the network works now. Last failure today: 15:12 Home: no internet for 14 min.", "warn"],
    ["memory is fine (1 of 2 MB free); the CPU is not overloaded (load 2 on 22 cores); failed services (they do not slow it down): a.service.", "warn"],
    ["10.0.0.9 (10.0.0.9) is reachable, but does not answer ping.", "warn"],
    ["something nobody thought of", "warn"],
    ["the internet works but names (DNS) do not.", "bad"],
    ["memory is SHORT (1210 of 31574 MB free); the CPU is not overloaded (load 5 on 22 cores); failed services (they do not slow it down): none.", "bad"],
    ["this laptop and the router are fine. The internet beyond the router is down: the router or the provider, not this laptop.", "bad"],
    ["the microphone (USB) is MUTED on this laptop.", "bad"],
    ["not connected to any network.", "bad"],
  ];
  for (const [line, tone] of tones) assert.equal(toneOf(line), tone, line);
});

test("a command's own output can carry a verdict; other text has none", () => {
  assert.deepEqual(verdictsIn("VERDICT: the network works now.\n  1 card", "net-check").map((v) => [v.check, v.line, v.details]), [["net-check", "the network works now.", "1 card"]]);
  assert.deepEqual(verdictsIn("start from the VERDICT line"), []);
});

test("an approval with a reason grows to show the whole command", () => {
  const M = islandModel();
  const size = (detail: string, reason = "It runs as root") => M.approvalSize({ detail, reason, questions: [] }).h as number;
  assert.ok(size("a".repeat(300)) > size("ls"));
  assert.equal(size("a\n".repeat(200)), size("a\n".repeat(50)));
  assert.ok(size("a\n".repeat(200)) <= M.tallestView());
  assert.deepEqual(M.approvalSize({ detail: "x".repeat(900), reason: "", questions: [] }), M.approvalSize(null));
});
