#!/usr/bin/env node
// replay.mjs - run a session transcript back through the publish gate and print what would have happened.
//
// This exists because a gate that only its author believes in is not a gate. The rules in
// gateway/publish-policy.ts are pure and the transcript carries everything the live gateway sees - the
// origin of each run (Pi's `customType`, or the bridge's `[pi-chat:…]` marker), each tool call with its
// arguments, each tool result, and each chat_post with the arguments it was given - so the 24h sample can be
// re-decided under the new rules instead of argued about.
//
// Usage:
//   node --experimental-strip-types eval/publish-policy/replay.mjs [session.jsonl] [--since=24h] [--csv]
//   node --experimental-strip-types eval/publish-policy/replay.mjs "$PI_SESSION_FILE" --since=... --until=...
//
// With no path it picks the session with the most activity (see findLatestSession), not the newest file:
// one-shot `pi --mode json` probes leave ~40 KB transcripts that would otherwise shadow a long session and make
// a pinned baseline window come back empty.
//
// What it does not do: it cannot replay a *reply*, only the agent-initiated posts, and it uses the state the
// transcript actually contains. A figure a turn measured in a tool result that has since been truncated by
// Pi's own context editing is missing here, which biases the result toward holding - the safe direction.

import { readFileSync } from "node:fs";

import { checkFigures, classifyOrigin, correctionNeedsHandle, corroborates, decideReason, duplicateOf, holdLifetimeMs, RELEASE_MAX_PER_TURN, resolveCorrection } from "../../gateway/publish-policy.ts";

const DEFAULT_SESSIONS = "/root/.pi/agent/sessions";

function arg(name, fallback) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

/** A duration (`24h`) or an absolute ISO start, so a baseline window can be named exactly. */
function parseSince(text) {
  const t = (text || "").trim();
  const iso = Date.parse(t);
  if (Number.isFinite(iso)) return { absolute: iso };
  const m = /^(\d+(?:\.\d+)?)([smhd])$/.exec(t);
  if (!m) return { ms: 24 * 3600_000 };
  const unit = { s: 1000, m: 60_000, h: 3600_000, d: 86_400_000 }[m[2]];
  return { ms: Number(m[1]) * unit };
}

const positional = process.argv.slice(2).find((a) => !a.startsWith("--"));
const sinceSpec = parseSince(arg("since", "24h"));
// The window has to be closable, or a documented result drifts every hour it is quoted. `--until=` pins the
// right edge (an ISO timestamp), so the run behind a number in a doc can be re-created exactly.
const untilRaw = arg("until", "");
const until = untilRaw ? Date.parse(untilRaw) : NaN;
const windowEnd = Number.isFinite(until) ? until : Date.now();
const sinceMs = Number.isFinite(sinceSpec.absolute) ? windowEnd - sinceSpec.absolute : sinceSpec.ms;
const cutoff = Number.isFinite(sinceSpec.absolute) ? sinceSpec.absolute : windowEnd - sinceSpec.ms;
const asCsv = process.argv.includes("--csv");

const file = positional || (await findLatestSession());
if (!file) {
  console.error(`no session file given and none found under ${DEFAULT_SESSIONS}`);
  process.exit(2);
}

// ---------------------------------------------------------------- transcript -> turns

/**
 * A turn is one run: it starts at a user message (human, if the bridge marked it) or at one of Pi's injected
 * machine messages, and owns every assistant part, tool call and tool result until the next such boundary.
 * That is the same unit the gateway tracks, and it is what makes "did this figure come from this turn"
 * answerable.
 */
const turns = [];
let current = null;
let posts = 0;

function newTurn(origin, text, ts, marker) {
  current = { origin, text: (text || "").slice(0, 120), ts, marker, items: [] };
  turns.push(current);
}

const allLines = readFileSync(file, "utf8").split("\n");
let records = 0;
for (const line of allLines) {
  if (!line.trim()) continue;
  records++;
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    continue;
  }
  const ts = Date.parse(entry.timestamp || "");
  if (!Number.isFinite(ts) || ts < cutoff || ts > windowEnd) continue;
  const type = entry.type;
  const message = entry.message || {};
  const role = message.role;

  if (type === "custom_message" || (type === "custom" && message?.customType)) {
    const customType = message.customType || entry.customType || "";
    if (!customType) continue;
    const body = contentText(message.content ?? entry.content);
    newTurn(classifyOrigin({ customType, text: body }), body, ts, customType);
    continue;
  }
  if (role === "user") {
    const body = contentText(message.content);
    const origin = classifyOrigin({ source: /\[pi-chat:[A-Za-z0-9_-]{3,40}\]/.test(body) ? "chat" : "pane", text: body });
    newTurn(origin, body, ts, origin === "human" ? "chat marker" : "pane");
    continue;
  }
  if (!current && type !== "message") continue;
  if (!current) newTurn("unknown", "", ts, "start of window");

  if (role === "assistant") {
    for (const part of message.content || []) {
      if (part?.type === "toolCall" && part.name) {
        current.items.push({ kind: "call", id: part.id, name: part.name, args: part.arguments || part.args || {}, ts });
        if (part.name === "chat_post") posts++;
      }
    }
    continue;
  }
  if (role === "toolResult") {
    current.items.push({ kind: "result", id: message.toolCallId, text: contentText(message.content), isError: !!message.isError, ts });
    continue;
  }
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p) => p?.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
}

// ---------------------------------------------------------------- replay

const MODE = { figures: arg("figures", "hold"), corrections: arg("corrections", "thread"), dedupeMs: Number(arg("dedupe-ms", 300_000)) };
const REFUSAL_CAP = Number(arg("correction-refusals", 2));
/** Overrides the per-origin hold lifetime and the release cap, so the old rule can be measured against the new. */
const HOLD_MS_OVERRIDE = Number(arg("hold-ms", 0));
const RELEASE_CAP = Number(arg("release-max", RELEASE_MAX_PER_TURN));
const outbox = [];
const rows = [];
const counters = { sent: 0, held: 0, released: 0, expired: 0, refused: 0, duplicate: 0 };
/**
 * Holds are live objects, not a terminal verdict: a hold dies at its origin's lifetime and a human turn
 * releases three at most. Without this the replay would report "9 held" as if all 9 eventually arrived, which
 * is exactly the claim the lifetime was introduced to make false.
 */
const onHold = [];
let lastTs = 0;
/** How many posts each human turn actually released, so the burst the cap prevents is a number and not a fear. */
const releasesPerTurn = [];

function ageHoldsAndRelease(now, isHumanTurn) {
  for (const row of onHold) {
    if (row.verdict === "held" && now - row.atMs >= (HOLD_MS_OVERRIDE > 0 ? HOLD_MS_OVERRIDE : holdLifetimeMs(row.origin))) row.verdict = "expired";
  }
  if (!isHumanTurn) return;
  const waiting = onHold.filter((row) => row.verdict === "held").sort((a, b) => a.atMs - b.atMs);
  const due = waiting.slice(0, RELEASE_CAP);
  if (due.length) releasesPerTurn.push(due.length);
  for (const row of due) row.verdict = "released";
}
let unthreadedCount = 0;
/** Refusals counted per turn (the turn object is the key), exactly as the gateway counts them. */
const refusalsByTurn = new Map();

for (const turn of turns) {
  const turnAt = turn.ts || lastTs || Date.now();
  lastTs = turnAt;
  ageHoldsAndRelease(turnAt, turn.origin === "human");
  const figures = new Set();
  const calls = new Map();
  for (const item of turn.items) {
    if (item.kind === "call") {
      calls.set(item.id, item);
      continue;
    }
    if (item.kind === "result") {
      const call = calls.get(item.id);
      if (!call || item.isError) continue;
      const argsText = JSON.stringify(call.args || {});
      if (call.name === "chat_post") {
        const a = call.args || {};
        const verdict = gate({ turn, args: a, figures, at: item.ts || call.ts });
        verdict.atMs = item.ts || call.ts || turnAt;
        verdict.origin = turn.origin;
        rows.push(verdict);
        if (verdict.verdict === "held") onHold.push(verdict);
        if (verdict.unthreaded) unthreadedCount++;
        continue;
      }
      // Exactly what gateway/index.ts does: a corroborating call contributes the numbers in its arguments and
      // in its result, and a call that counted the agent's own prose contributes nothing.
      if (!corroborates(argsText)) continue;
      for (const n of `${argsText} ${item.text || ""}`.match(/\d[\d,]*(?:\.\d+)?/g) || []) figures.add(n.replace(/,/g, ""));
    }
  }
}

// The gate, in the same order the live one applies it.
function gate({ turn, args, figures, at }) {
  const text = (args.text || "").trim();
  const space = (args.space || "").trim() || "spaces/replay-default";
  const decided = decideReason({ reason: args.reason, origin: turn.origin });
  let thread = (args.thread || "").trim() || undefined;
  let targetSpace = space;
  let error;
  let corrected;
  if (decided.reason === "correction") {
    const v = resolveCorrection({ space, thread, corrects: args.corrects, outbox, mode: MODE.corrections });
    if (!v.ok) {
      error = v.error;
    } else {
      if (v.space) targetSpace = v.space;
      if (v.thread) thread = v.thread;
      corrected = v.via;
    }
  }
  let holdReason;
  let figDetail = "";
  if (!error && decided.reason === "peer") {
    const v = checkFigures({ text, toolTexts: [...figures], mode: MODE.figures });
    figDetail = `${v.matched.length}/${v.matched.length + v.unverified.length}`;
    if (!v.ok) holdReason = v.reason;
  }
  const dupe = !error && !holdReason ? duplicateOf(outbox, { space: targetSpace, text }, at, MODE.dedupeMs) : undefined;
  // The same refusal the gateway applies, cap included, so the replay's "refused" column is the live number.
  let unthreaded = false;
  if (!error && MODE.corrections === "thread" && correctionNeedsHandle({ origin: turn.origin, reason: decided.reason, text, thread, corrects: args.corrects })) {
    const used = refusalsByTurn.get(turn) || 0;
    if (used < REFUSAL_CAP) {
      refusalsByTurn.set(turn, used + 1);
      error = "unthreaded correction wording: pass corrects: with the handle the earlier post returned";
    } else {
      unthreaded = true;
    }
  } else if (!error && !thread && (text || "").match(/^\s*(?:\*\*|#)?\s*(?:same-day\s+)?(?:final\s+)?(?:second\s+|third\s+)?(?:correction|correcting|retract\w*|retir\w*|amend\w*|addendum|fixing|backing\s+out|closing\s+the\s+loop)/i)) {
    unthreaded = true;
  }
  const verdict = error ? "refused" : holdReason ? "held" : dupe ? "duplicate" : "sent";
  if (!error) outbox.push({ id: `replay-${outbox.length}`, space: targetSpace, thread, text, at, status: verdict === "sent" ? "queued" : verdict === "held" ? "held" : "queued" });
  return {
    at,
    origin: turn.origin,
    claimed: args.reason || "",
    reason: decided.reason,
    verdict,
    holdReason,
    error,
    corrected,
    figures: figDetail,
    unthreaded,
    text,
    turnText: turn.text,
  };
}

// The verdict a post *ends* with is the one a person experiences: a hold either ages out or is released by a
// human turn, so the counters are read off the final verdicts, not the ones the gate returned at call time.
ageHoldsAndRelease(windowEnd, false);
for (const row of rows) counters[row.verdict] = (counters[row.verdict] || 0) + 1;

// ---------------------------------------------------------------- report

// An empty window is a fact about the window, not a crash. It happens whenever the chosen transcript has no
// runs inside --since/--until, which is how a documented baseline silently stops being reproducible.
if (turns.length === 0) {
  console.error(`no turns in window: ${file}`);
  console.error(`  looked for runs at ${new Date(cutoff).toISOString()} .. ${new Date(windowEnd).toISOString()}`);
  console.error(`  the transcript has ${records} records; pass the session path explicitly, or widen --since`);
  process.exit(1);
}

const started = new Date(Math.min(...turns.map((t) => t.ts)));
const ended = new Date(Math.max(...turns.map((t) => t.ts)));
console.log(`session   ${file}`);
console.log(`window    ${(sinceMs / 3600_000).toFixed(2)}h  replayed ${started.toISOString()} -> ${ended.toISOString()}${Number.isFinite(until) ? "  (pinned with --until)" : ""}`);
console.log(`turns     ${turns.length} (${countBy(turns.map((t) => t.origin))})   chat_post calls ${posts}`);
console.log(`settings  figures=${MODE.figures} corrections=${MODE.corrections} dedupe=${MODE.dedupeMs / 1000}s`);
console.log("");

if (asCsv) {
  console.log("at,origin,claimed,reason,verdict,figures,note,text");
  for (const r of rows) {
    // A post body is free text full of commas and quotes, so the CSV has to quote it rather than strip it.
    console.log([
      new Date(r.at).toISOString(),
      csv(r.origin),
      csv(r.claimed),
      csv(r.reason),
      csv(r.verdict + (r.unthreaded ? " unthreaded-correction" : "")),
      csv(r.figures),
      csv(r.holdReason || r.error || r.corrected || ""),
      // Truncated to 200 chars for the column, and marked: two posts that share a 200-char prefix are not
      // the same body, which is exactly what the dedupe rule keys on.
      csv(r.text.replace(/[\r\n]+/g, " ").slice(0, 200) + (r.text.length > 200 ? " …" : "")),
    ].join(","));
  }
} else {
  console.log("time            origin   claimed    reason       verdict     figs  text");
  for (const r of rows) {
    const t = new Date(r.at);
    const hh = `${String(t.getUTCHours()).padStart(2, "0")}:${String(t.getUTCMinutes()).padStart(2, "0")}:${String(t.getUTCSeconds()).padStart(2, "0")}`;
    console.log(`${hh}  ${pad(r.origin, 8)} ${pad(r.claimed || "-", 10)} ${pad(r.reason, 12)} ${pad(r.verdict, 9)} ${pad(r.figures || "-", 5)}  ${r.text.replace(/[\r\n]+/g, " ").slice(0, 74)}`);
  }
  console.log("");
  console.log("verdict totals");
  for (const [k, v] of Object.entries(counters)) console.log(`  ${pad(k, 9)} ${v}`);
  const sentBefore = rows.length;
  console.log(`reads like a correction with no corrects: ${unthreadedCount} allowed after the per-turn refusal cap of ${REFUSAL_CAP} (see "refused" above)`);
  const reached = counters.sent + counters.released;
  console.log(`\nwould have reached the phone : ${reached} of ${sentBefore} (${counters.sent} at once, ${counters.released} released from a hold by a later human turn)`);
  console.log(`would not have reached it   : ${counters.held + counters.expired + counters.refused + counters.duplicate} (refused ${counters.refused}, duplicate ${counters.duplicate}, expired ${counters.expired}, still held at the close ${counters.held})`);
  if (releasesPerTurn.length) console.log(`  largest release in one human turn: ${Math.max(...releasesPerTurn)} across ${releasesPerTurn.length} releasing turn(s) (cap ${RELEASE_CAP})`);
  if (counters.released) console.log(`  hold lifetimes used: peer/pulse/resume ${Math.round(holdLifetimeMs("pulse") / 60_000)}m, schedule ${holdLifetimeMs("schedule") / 3600_000}h, human/unknown 24h (--hold-ms=<n> overrides them)`);
  const byOrigin = {};
  for (const r of rows) {
    byOrigin[r.origin] = byOrigin[r.origin] || { total: 0, blocked: 0 };
    byOrigin[r.origin].total++;
    if (r.verdict !== "sent" && r.verdict !== "released") byOrigin[r.origin].blocked++;
  }
  if (rows.length !== posts) console.log(`\nnote: ${posts - rows.length} chat_post call(s) had no tool result inside the window, so they are not replayed`);
  console.log("\nby turn origin");
  for (const [k, v] of Object.entries(byOrigin)) console.log(`  ${pad(k, 9)} ${v.blocked}/${v.total} blocked`);
}

function csv(value) {
  const s = String(value ?? "").replace(/"/g, '""');
  return /[",\n]/.test(s) ? `"${s}"` : s;
}

function pad(value, width) {
  const s = String(value ?? "");
  return s.length > width ? `${s.slice(0, width - 1)}…` : s.padEnd(width);
}
function countBy(list) {
  const c = {};
  for (const v of list) c[v] = (c[v] || 0) + 1;
  return Object.entries(c)
    .map(([k, v]) => `${k} ${v}`)
    .join(", ");
}

async function findLatestSession() {
  const { readdirSync, statSync } = await import("node:fs");
  // Newest file is the wrong answer: a subagent probe transcript written a minute ago has almost nothing in it,
  // and a pinned window replayed against it reports an empty run. Rank by how much activity a transcript holds,
  // and let an explicit path (or $PI_SESSION_FILE) always win.
  if (process.env.PI_SESSION_FILE && exists(process.env.PI_SESSION_FILE)) return process.env.PI_SESSION_FILE;
  let best = { size: 0, ts: 0, path: "" };
  for (const dir of safeList(DEFAULT_SESSIONS)) {
    for (const f of safeList(`${DEFAULT_SESSIONS}/${dir}`)) {
      if (!f.endsWith(".jsonl")) continue;
      const path = `${DEFAULT_SESSIONS}/${dir}/${f}`;
      const stamp = Date.parse(f.slice(0, 24).replace(/-/g, (m) => m).replace(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})/, "$1T$2:$3:$4"));
      const mtime = Number.isFinite(stamp) ? stamp : 0;
      const size = sizeOf(path);
      if (size > best.size || (size === best.size && mtime >= best.ts)) best = { size, ts: mtime, path };
    }
  }
  return best.path;

  function exists(p) {
    try {
      return statSync(p).isFile();
    } catch {
      return false;
    }
  }

  function sizeOf(p) {
    try {
      return statSync(p).size;
    } catch {
      return 0;
    }
  }

  function safeList(p) {
    try {
      return readdirSync(p);
    } catch {
      return [];
    }
  }
}
