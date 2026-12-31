import assert from "node:assert/strict";
import { test } from "node:test";
import { islandModel } from "./islandModel.js";

const M = islandModel();
const BASE = "https://tk-hub.example.ts.net";

test("Chrome notifications from a quiet origin are recognised", () => {
  const quiet = ["claude.ai"];
  assert.equal(M.quietOrigin("Google Chrome", "", "Claude\n<a href=\"https://claude.ai/\">claude.ai</a>\n\nYour task is done", quiet), true);
  assert.equal(M.quietOrigin("Chromium", "", "code.claude.ai\nDone", quiet), true);
  assert.equal(M.quietOrigin("Google Chrome", "", "mail.google.com\nNew mail about claude", quiet), false);
  assert.equal(M.quietOrigin("Google Chrome", "", "notclaude.ai\nhi", quiet), false);
  assert.equal(M.quietOrigin("Slack", "", "claude.ai\nhi", quiet), false);
  assert.equal(M.quietOrigin("Google Chrome", "", "claude.ai", []), false);
});

test("hub mode: #07, a board or a page jumps; anything else is a question", () => {
  const agents = [
    { source: "hub", nn: "07", project: "export-csv", status: "working", title: "CSV", url: BASE + "/#/ticket/a/07" },
    { source: "hub", nn: "07", project: "receipts", status: "blocked", title: "Receipts", url: BASE + "/#/ticket/b/07" },
    { source: "hub", nn: "03", project: "receipts", status: "done", title: "Fmt", url: BASE + "/#/ticket/b/03" },
    { nn: "", project: "local", status: "working", url: "" },
  ];
  const meetings = [{ project: "itm-9909" }];
  const url = (t: string) => M.hubJump(t, agents, meetings, BASE)?.url ?? null;
  assert.equal(url("#07"), BASE + "/#/ticket/b/07");
  assert.equal(url("#7"), BASE + "/#/ticket/b/07");
  assert.equal(url("export-csv#07"), BASE + "/#/ticket/a/07");
  assert.equal(url("#99"), null);
  assert.equal(url("receipts"), BASE + "/#/ticket/b/07");
  assert.equal(url("open Today"), BASE + "/#/today");
  assert.equal(url("day"), BASE + "/#/today");
  assert.equal(url("cards"), BASE + "/#/live");
  assert.equal(url("live board"), BASE + "/#/live");
  assert.equal(url("itm-9909"), BASE + "/#/projects");
  assert.equal(url("what's blocking pythian?"), null);
  assert.equal(M.hubJump("#07", agents, meetings, ""), null);
});

test("Island Chat takes a third of the screen, the other tabs keep their size", () => {
  const size = (w: number, h: number, unit = 1) => ({ ...M.chatSize(w, h, unit) });
  assert.deepEqual(size(1920, 1080), { w: 960, h: 720, r: 44 });
  assert.deepEqual(size(1920, 1080, 1.25), { w: 768, h: 576, r: 44 });
  // Portrait: no narrower than the other tabs, still a third.
  assert.deepEqual(size(1080, 1920), { w: 720, h: 960, r: 44 });
  assert.deepEqual(size(0, 0), { w: 720, h: 400, r: 44 });
  assert.deepEqual({ ...M.sizeFor("workspace-expanded", { chat: size(1920, 1080) }, null) }, { w: 960, h: 720, r: 44 });
  assert.deepEqual({ ...M.sizeFor("workspace-expanded", { chat: null }, null) }, { w: 720, h: 400, r: 44 });
});

test("a chat answer splits into prose and code blocks", () => {
  const parts = (t: string) => Array.from(M.messageParts(t) as ArrayLike<{ code: boolean; lang: string; text: string }>, (p) => [p.code ? p.lang || "code" : "-", p.text]);
  assert.deepEqual(parts("Hi\n\n```bash\nip a\n\nip r\n```\n\nDone."), [["-", "Hi"], ["bash", "ip a\n\nip r"], ["-", "Done."]]);
  assert.deepEqual(parts("1. Run\n   ```\n   a\n     b\n   ```\n2. Next"), [["-", "1. Run"], ["code", "a\n  b"], ["-", "2. Next"]]);
  // Still streaming: the open block runs to the end.
  assert.deepEqual(parts("See\n```py\nx = 1"), [["-", "See"], ["py", "x = 1"]]);
  assert.deepEqual(parts("Use `ls` or ```ls``` inline"), [["-", "Use `ls` or ```ls``` inline"]]);
  assert.deepEqual(parts(""), []);
});
