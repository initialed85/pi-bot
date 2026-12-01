/**
 * publish-policy.test.ts - the rules, asserted against the cases that motivated them.
 *
 * Run: npm test (node --experimental-strip-types --test)
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  checkFigures,
  classifyOrigin,
  corroborates,
  decideReason,
  correctionNeedsHandle,
  duplicateOf,
  figuresOf,
  gateOrigin,
  holdLifetimeMs,
  isOriginNeutral,
  isPersonOrigin,
  RELEASE_MAX_PER_TURN,
  looksLikeCorrection,
  reasonFromOrigin,
  resolveCorrection,
} from "./publish-policy.ts";

describe("classifyOrigin", () => {
  it("calls a bridge-marked Chat message human", () => {
    assert.equal(classifyOrigin({ source: "chat", text: "[pi-chat:cd8ea4740aafe789] initialed85 _ <e@x>: hi" }), "human");
  });
  it("prefers pi-team-room v0.3.0's own turnOrigin label", () => {
    assert.equal(classifyOrigin({ customType: "pi-team-room-wake", turnOrigin: "peer" }), "peer");
    // An unknown label is not an origin: the customType fallback still has to work.
    assert.equal(classifyOrigin({ customType: "pi-team-room-pulse", turnOrigin: "whatever" }), "pulse");
    assert.equal(classifyOrigin({ source: "pane", turnOrigin: "peer" }), "peer");
  });
  it("refuses to let an informational injection decide an origin", () => {
    // pi-team-room's checkpoint restatement carries `details.turnOrigin: "pulse"` as a guess about the run.
    // Believing it re-labelled a person's DM turn as machine work and dropped the answer (bridge log
    // 2026-12-01T09:38:41Z, turn c8c833544ce0cf20, dm=true, personAsked=true).
    assert.equal(classifyOrigin({ customType: "pi-team-room-checkpoint", turnOrigin: "pulse" }), "unknown");
    assert.equal(classifyOrigin({ customType: "turn-stats", turnOrigin: "peer" }), "unknown");
    assert.ok(isOriginNeutral("pi-team-room-checkpoint"));
    assert.ok(isOriginNeutral(" turn-stats "), "the label is matched trimmed");
    // A real wake is still a wake, whatever else is in the vocabulary.
    assert.ok(!isOriginNeutral("pi-team-room-wake"));
    assert.ok(!isOriginNeutral("pi-team-room-pulse"));
    assert.ok(!isOriginNeutral(""));
  });
  it("gates a mixed run as machine work without rewriting who opened it", () => {
    assert.equal(gateOrigin("human", true), "peer", "an unprompted post from a mixed run cannot claim the human pass");
    assert.equal(gateOrigin("pane", true), "peer");
    assert.equal(gateOrigin("human", false), "human", "one person's messages in one run is not mixed");
    assert.equal(gateOrigin("peer", true), "peer", "a machine run is already gated");
    assert.ok(isPersonOrigin("human") && isPersonOrigin("pane"));
    assert.ok(!isPersonOrigin("pulse") && !isPersonOrigin("unknown"));
  });
  it("reads Pi's own customType for each machine wake", () => {
    assert.equal(classifyOrigin({ customType: "pi-team-room-pulse", text: "Team pulse (machine-wide shared context):" }), "pulse");
    assert.equal(classifyOrigin({ customType: "pi-team-room-wake", text: "[Team inbox — followUp — 4 queued messages]" }), "peer");
    assert.equal(classifyOrigin({ customType: "pi-team-room-attach", text: "7 teammate messages arrived" }), "peer");
    assert.equal(classifyOrigin({ customType: "schedule-run", text: "Review pi-chat's reply gate" }), "schedule");
    assert.equal(classifyOrigin({ customType: "auto-resume-prompt", text: "(auto-resume) This session stopped" }), "resume");
  });
  it("falls back to the text when a wake arrives as an ordinary message", () => {
    assert.equal(classifyOrigin({ source: "pane", text: "[Team inbox — followUp] owns: home-ops\nhome-ops: ..." }), "peer");
    assert.equal(classifyOrigin({ source: "pane", text: "Team pulse (machine-wide shared context): - pi-ed" }), "pulse");
    assert.equal(classifyOrigin({ source: "pane", text: "so what's the shape of where we're headed" }), "pane");
  });
  it("does not guess when it has nothing to go on", () => {
    assert.equal(classifyOrigin({ text: "" }), "unknown");
  });
});

describe("decideReason", () => {
  it("overrides the self-reported manual on a pulse turn - the 8-of-25 case", () => {
    const d = decideReason({ reason: "manual", origin: "pulse" });
    assert.equal(d.reason, "peer");
    assert.match(d.note, /not human/);
  });
  it("keeps human for a human turn and schedule for a scheduled run", () => {
    assert.equal(decideReason({ reason: "manual", origin: "human" }).reason, "human");
    assert.equal(decideReason({ reason: "manual", origin: "pane" }).reason, "human");
    assert.equal(decideReason({ reason: "resume", origin: "resume" }).reason, "schedule");
    assert.equal(decideReason({ reason: "schedule", origin: "schedule" }).reason, "schedule");
  });
  it("honours an honest machine claim", () => {
    assert.equal(decideReason({ reason: "peer", origin: "peer" }).reason, "peer");
  });
  it("leaves correction to the caller's routing rule", () => {
    assert.equal(decideReason({ reason: "correction", origin: "pulse" }).reason, "correction");
  });
  it("maps an origin we never heard a reason for", () => {
    assert.equal(reasonFromOrigin("pulse"), "peer");
    assert.equal(reasonFromOrigin("unknown"), "peer");
  });
});

describe("figuresOf", () => {
  it("normalises thousands separators and counts both sides of a ratio", () => {
    assert.deepEqual(figuresOf("1,260 sessions and 23 of 32 posts"), ["1260", "23", "32"]);
  });
  it("ignores dates and clock times, which are not claims about the world", () => {
    assert.deepEqual(figuresOf("at 10:03Z on 2026-11-30 the window is 131072"), ["131072"]);
    assert.deepEqual(figuresOf("2026-11-27T02:14:09Z"), []);
  });
  it("keeps decimals whole-number-comparable", () => {
    assert.deepEqual(figuresOf("floor 7.667x"), ["7.667"]);
  });
});

describe("corroborates", () => {
  it("refuses a count taken from a session transcript - the 581 case", () => {
    assert.equal(corroborates("grep -c cache_warm /root/.pi/agent/sessions/--workspace-rooter--/2026-11-27.jsonl"), false);
    assert.equal(corroborates("cat /workspace/pi-ed/hack/writer-proof.jsonl"), false);
  });
  it("refuses counts from shipped builds, source maps and docs", () => {
    assert.equal(corroborates("grep -rn idle /root/.pi/agent/install/releases/1.7.0/node_modules/@earendil-works/pi-coding-agent/dist"), false);
    assert.equal(corroborates("jq .sdk.js.map"), false);
    assert.equal(corroborates("grep warm /workspace/pi-bot/README.md"), false);
    assert.equal(corroborates("grep warm /tmp/sdk.pretty.js"), false);
  });
  it("accepts a measurement from a running process's log", () => {
    assert.equal(corroborates("kubectl exec -n slopyphus pod/pi-ed -- grep -c 'cache_warm' /var/log/pi/usage.jsonl"), true);
    assert.equal(corroborates("kubectl logs pi-bot-bridge-0 --since=24h | grep -c queued outbound"), true);
  });
});

describe("checkFigures", () => {
  const numbersFromGrepOfOwnTranscript = ["581", "291", "254"];
  it("holds the 581 post: the figure came from prose, so the turn supplies nothing", () => {
    // index.ts is what drops the transcript numbers; here the effect of that drop is asserted.
    const v = checkFigures({ text: "Correction: 581 warm spends.", toolTexts: [], mode: "hold" });
    assert.equal(v.ok, false);
    assert.deepEqual(v.unverified, ["581"]);
  });
  it("passes a figure the turn actually measured", () => {
    const v = checkFigures({ text: "138,000 tokens is the idle bar.", toolTexts: ["bar=138000 tokens"], mode: "hold" });
    assert.equal(v.ok, true);
    assert.deepEqual(v.matched, ["138000"]);
  });
  it("distinguishes a numberless post from an unverified one", () => {
    assert.equal(checkFigures({ text: "Deploy is done, shipping now.", toolTexts: ["12 things"], mode: "hold" }).noFigures, true);
    assert.equal(checkFigures({ text: "Deploy is done, shipping now.", toolTexts: ["12 things"], mode: "hold" }).ok, false);
    assert.equal(checkFigures({ text: "Deploy is done, shipping now.", toolTexts: ["12 things"], mode: "figures-only" }).ok, true);
    assert.equal(checkFigures({ text: "581 spends", toolTexts: numbersFromGrepOfOwnTranscript, mode: "figures-only" }).ok, true, "the set is what index.ts filtered, so it must contain only corroborated numbers");
  });
  it("off mode reports without blocking, so the rule can be measured before it is believed", () => {
    const v = checkFigures({ text: "581 spends", toolTexts: [], mode: "off" });
    assert.equal(v.ok, true);
    assert.deepEqual(v.unverified, ["581"]);
  });
});

describe("duplicateOf", () => {
  const at = 1_000_000;
  it("collapses an identical body retried into a second space", () => {
    const prior = [{ id: "a", space: "spaces/X", text: "The bar is 138k.", at, status: "delivered" }];
    const hit = duplicateOf(prior, { space: "spaces/Y", text: "The bar is 138k." }, at + 60_000, 300_000);
    assert.equal(hit?.id, "a");
  });
  it("ignores whitespace and case differences", () => {
    const prior = [{ id: "a", space: "spaces/X", text: "Root cause found\n", at, status: "delivered" }];
    assert.equal(duplicateOf(prior, { space: "spaces/X", text: "  root   cause FOUND  " }, at + 1000, 300_000)?.id, "a");
  });
  it("lets a genuine retry after a failure through", () => {
    const prior = [{ id: "a", space: "spaces/X", text: "same", at, status: "failed" }];
    assert.equal(duplicateOf(prior, { space: "spaces/X", text: "same" }, at + 1000, 300_000), undefined);
  });
  it("expires out of the window", () => {
    const prior = [{ id: "a", space: "spaces/X", text: "same", at, status: "delivered" }];
    assert.equal(duplicateOf(prior, { space: "spaces/X", text: "same" }, at + 301_000, 300_000), undefined);
    assert.equal(duplicateOf(prior, { space: "spaces/X", text: "same" }, at + 1000, 0), undefined, "window 0 turns the collapse off");
  });
});

describe("resolveCorrection", () => {
  const outbox = [
    { id: "threaded", space: "spaces/X", thread: "spaces/X/threads/t1", messageName: "spaces/X/messages/c.aaa", status: "delivered" },
    { id: "rooted", space: "spaces/X", messageName: "spaces/X/messages/abc123", status: "delivered" },
  ];
  it("refuses an unthreaded correction rather than opening a new root claim", () => {
    const v = resolveCorrection({ space: "spaces/X", outbox, mode: "thread" });
    assert.equal(v.ok, false);
    assert.match((v as any).error, /names what it corrects/);
  });
  it("inherits the thread of the post it corrects", () => {
    const v = resolveCorrection({ space: "spaces/Y", corrects: "threaded", outbox, mode: "thread" });
    assert.equal(v.ok, true);
    assert.equal((v as any).thread, "spaces/X/threads/t1");
    assert.equal((v as any).space, "spaces/X", "a correction follows the conversation the reader is in");
  });
  it("accepts a thread named directly", () => {
    const v = resolveCorrection({ space: "spaces/X", thread: "spaces/X/threads/t9", outbox, mode: "thread" });
    assert.equal((v as any).thread, "spaces/X/threads/t9");
  });
  it("derives a thread from a threaded Chat message name", () => {
    const v = resolveCorrection({ space: "spaces/X", corrects: "spaces/X/messages/c.bbb", outbox: [...outbox, { id: "x", space: "spaces/X", messageName: "spaces/X/messages/c.bbb", status: "delivered" }], mode: "thread" });
    assert.equal((v as any).thread, "spaces/X/threads/bbb");
  });
  it("says so when the post being corrected has no thread to correct", () => {
    const v = resolveCorrection({ space: "spaces/X", corrects: "rooted", outbox, mode: "thread" });
    assert.equal(v.ok, false);
    assert.match((v as any).error, /no thread to carry a correction/);
  });
  it("rejects a handle that matches nothing sent", () => {
    const v = resolveCorrection({ space: "spaces/X", corrects: "zzzz", outbox, mode: "thread" });
    assert.equal(v.ok, false);
    assert.match((v as any).error, /matches no post/);
  });
  it("legacy mode is the old behaviour, kept so the gate can be measured against its baseline", () => {
    const v = resolveCorrection({ space: "spaces/X", outbox, mode: "legacy" });
    assert.equal(v.ok, true);
  });
  it("rejects a malformed thread", () => {
    const v = resolveCorrection({ space: "spaces/X", thread: "not-a-thread", outbox, mode: "thread" });
    assert.equal(v.ok, false);
  });
  it("demands a handle from correction wording on a machine turn", () => {
    const text = "**Correction to my last post: the restart count was wrong.**";
    assert.equal(correctionNeedsHandle({ origin: "pulse", reason: "peer", text }), true);
    assert.equal(correctionNeedsHandle({ origin: "peer", reason: "peer", text }), true);
    assert.equal(correctionNeedsHandle({ origin: "schedule", reason: "schedule", text }), true);
    assert.equal(correctionNeedsHandle({ origin: "resume", reason: "peer", text }), true);
    // A human-asked turn is not argued with; it is allowed to sound like a correction.
    assert.equal(correctionNeedsHandle({ origin: "human", reason: "human", text }), false);
    // Anything that already carries a route, or declares itself a correction (resolveCorrection's job), is not.
    assert.equal(correctionNeedsHandle({ origin: "pulse", reason: "peer", text, corrects: "4f2a1b" }), false);
    assert.equal(correctionNeedsHandle({ origin: "pulse", reason: "peer", text, thread: "spaces/sp1/threads/t9" }), false);
    assert.equal(correctionNeedsHandle({ origin: "pulse", reason: "correction", text }), false);
    assert.equal(correctionNeedsHandle({ origin: "pulse", reason: "peer", text: "Drift check: fleet clean, no restarts." }), false);
  });
  it("gives a hold the lifetime of the claim it is waiting on", () => {
    // The only thing that releases a hold is a human turn, and the pinned window had 1 in 106 turns, so a
    // day-long hold is a stale assertion delivered after the decision it was written for.
    assert.equal(holdLifetimeMs("peer"), 90 * 60_000);
    assert.equal(holdLifetimeMs("pulse"), 90 * 60_000);
    assert.equal(holdLifetimeMs("resume"), 90 * 60_000);
    assert.equal(holdLifetimeMs("schedule"), 6 * 3600_000, "a scheduled job's finding stays relevant a day");
    assert.equal(holdLifetimeMs("human"), 24 * 3600_000);
    assert.equal(holdLifetimeMs("unknown"), 24 * 3600_000);
    assert.equal(RELEASE_MAX_PER_TURN, 3, "a human turn must not flush every suppressed post at once");
    // The per-origin override is the operator's knob and the test seam: a 90-minute hold cannot be waited out.
    assert.equal(holdLifetimeMs("pulse", { pulse: 250 }), 250);
    assert.equal(holdLifetimeMs("pulse", { peer: 250 }), 90 * 60_000, "one origin's override does not leak");
    assert.equal(holdLifetimeMs("peer", {}), 90 * 60_000);
  });
  it("recognises correction wording that arrived without a corrects", () => {
    // Every positive is the first characters of a real post in the 24h sample; the negatives are posts from
    // the same window that were not corrections.
    for (const t of [
      "**Correction to both of my last two posts. My error, found by rooter's objection.**",
      "**Retiring a number, and the conclusion changed with it.**",
      "**Amending what I told you two minutes ago: the pulse change is not a config change.**",
      "**Addendum to the file-upstream question** (same decision, one extra clause)",
      "**Same-day correction: slopyphus showed two of the inputs were wrong or stale**",
      "**Fixing one number in my last message — the bar clears at ~138k tokens**",
      "**Final correction on the prompt-size number — and it settles the `cost` block**",
      "**Second correction on warming, same day — two lines I sent you 40 minutes ago were wrong.**",
    ]) {
      assert.ok(looksLikeCorrection(t), `expected a correction opener: ${t.slice(0, 32)}`);
    }
    for (const t of [
      "**Drift check 21:37Z: fleet clean, and the cache-warm evidence got stronger.**",
      "**Roll is going — one number changed, and one behaviour change you should know about.**",
      "36 outbound posts in 24h.",
      "**Question answered — the one I said was blocking the report.**",
    ]) {
      assert.ok(!looksLikeCorrection(t), `should not read as a correction: ${t.slice(0, 32)}`);
    }
  });
});
