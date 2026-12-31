// The harness's checks (net-check, audio-check, …) print what they found on a
// "VERDICT: …" line, with the steps under it. The island shows that line on a
// card of its own, so the finding is read as code wrote it and not as the
// model retold it.

export type Tone = "good" | "warn" | "bad";

export interface Verdict {
  /** The check that ran: "net-check", "laptop-check teams". */
  check: string;
  line: string;
  tone: Tone;
  /** What the check printed under its verdict. */
  details: string;
}

const MAX_DETAILS = 4000;

/** The card's colour, read from the verdict's words. Anything unclear is amber, never green. */
export function toneOf(line: string): Tone {
  const s = line
    .replace(/\([^)]*\)/g, "")
    .replace(/failed services\s*:\s*none/i, "")
    .replace(/\bnot overloaded\b/gi, "fine")
    .replace(/\bdoes not answer ping\b/gi, "but quiet");
  if (/\b(muted|short|down|overloaded|not connected|no route|no address|no answer|nothing answers|not found|failed to)\b|\b(do|does)(n't| not)( (answer|work)\b|\s*\.?\s*$)|\bis off\b/i.test(s)) return "bad";
  if (/\bbut\b|\balmost\b|\bfailed services\b|\blast failure\b|\blogin page\b|\bno (microphone|app)\b/i.test(s)) return "warn";
  return /\b(works?|fine|reachable|ok|healthy|is on)\b/i.test(s) ? "good" : "warn";
}

/**
 * The verdicts in a text of "$ command" blocks (what the harness looked up
 * before the model started), or in one command's output when `command` is given.
 */
export function verdictsIn(text: string, command = ""): Verdict[] {
  const out: Verdict[] = [];
  let check = command, open: { v: Verdict; lines: string[] } | null = null;
  const close = () => {
    if (open) { open.v.details = open.lines.join("\n").trim().slice(0, MAX_DETAILS); out.push(open.v); }
    open = null;
  };
  for (const line of text.split("\n")) {
    const cmd = /^\$ (\S.*)$/.exec(line);
    if (cmd) { close(); check = cmd[1]; continue; }
    const m = /^VERDICT:\s*(\S.*)$/.exec(line);
    if (m) { close(); open = { v: { check, line: m[1].trim(), tone: toneOf(m[1]), details: "" }, lines: [] }; continue; }
    // A blank line ends a check's block; what follows is written for the model.
    if (!line.trim()) { close(); continue; }
    open?.lines.push(line);
  }
  close();
  return out;
}
