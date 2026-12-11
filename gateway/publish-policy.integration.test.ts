/**
 * publish-policy.integration.test.ts - the gate, driven through the real extension.
 *
 * The unit tests prove the rules compute. This proves the rules are actually wired to `chat_post`: origin
 * comes from the running turn, a peer figure with nothing behind it goes out flagged rather than held, a
 * correction lands in a thread, and an identical retry collapses.
 *
 * It boots the real extension against a stub Pi (`outbox-harness.ts`), with no bridge and no Chat: the outbox
 * is the seam. GET /v1/outbox is what the bridge would have claimed, so "posted" here means "would have
 * reached Ed's phone". Nothing is held any more - a post that passes the gate is sent.
 *
 * Run: npm test
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { bootGateway, type Gateway } from "./outbox-harness.ts";

let gw: Gateway;
const post = (args: any) => gw.post(args);
const claimed = () => gw.claimed();
const drain = () => gw.drain();
const pulseTurn = (text?: string) => gw.pulseTurn(text);
const humanTurn = (text: string) => gw.humanTurn(text);
const measured = (id: string, command: string, output: string) => gw.measured(id, command, output);
const nextMarker = () => gw.marker();

before(async () => {
  gw = await bootGateway({ port: 18099, token: "integration-token", name: "integration" });
});

after(async () => {
  await gw.shutdown();
});

describe("chat_post publish gate", () => {

  // Each case starts its own run: Pi settles the previous one, and the gateway's mixed-run rule depends on
  // that (an injection *inside* a run never fires agent_start, so an un-settled turn is a run still going).
  beforeEach(async () => {
    await gw.endRun();
    await drain();
  });

  it("queues a pulse-origin post whose figure this turn did not measure, with the figures flag on it", async () => {
    await pulseTurn();
    const r = await post({ space: "spaces/sp1", text: "581 warm spends fleet-wide over 24h." });
    assert.match(r.text, /Queued/);
    assert.match(r.text, /not produced by this turn/);
    assert.equal(r.details.origin, "pulse");
    assert.equal(r.details.reason, "peer");
    assert.deepEqual((await claimed()).length, 1, "an unverified figure does not hold the post");
  });

  it("sends the same post even when the number exists in its own transcript grep, flagging it", async () => {
    // The 581 case exactly: a grep did print 581, but what it counted was the agent's own prose, so the
    // figure rule never sees it and the record says so.
    await pulseTurn();
    await measured("c1", "grep -c cache_warm /root/.pi/agent/sessions/--workspace-rooter--/2026-11-27.jsonl", "581");
    const r = await post({ space: "spaces/sp1", text: "581 warm spends." });
    assert.equal(r.details.queued, true);
    assert.match(r.text, /not produced by this turn/);
  });

  it("posts a peer-origin figure the turn measured from a live process", async () => {
    await pulseTurn();
    await measured("c2", "kubectl logs pi-bot-bridge-0 --since=24h | grep -c 'queued outbound'", "36");
    const r = await post({ space: "spaces/sp1", text: "36 outbound posts in 24h." });
    assert.equal(r.details.status, undefined, `expected a real post, got: ${r.text}`);
    const items = await claimed();
    assert.equal(items.length, 1);
    assert.equal(items[0].reason, "peer");
    assert.equal(items[0].origin, "pulse");
  });

  it("does not gate a human-origin turn", async () => {
    await humanTurn("what is the warm spend count?");
    const r = await post({ space: "spaces/sp1", text: "The bar is 138,000 tokens for opus." });
    assert.match(r.text, /Queued|Posted/);
    const items = await claimed();
    const mine = items.find((i) => i.text === "The bar is 138,000 tokens for opus.");
    assert.equal(mine?.reason, "human", `expected a human post, got ${JSON.stringify(items.map((i) => `${i.reason}/${i.origin}`))}`);
  });

  it("collapses an identical retry aimed at a different space", async () => {
    await humanTurn("say it again in the other room");
    const first = await post({ space: "spaces/sp1", text: "Root cause: stale run discarded before decide()." });
    assert.match(first.text, /Queued|Posted/);
    await claimed();
    const second = await post({ space: "spaces/sp2", text: "Root cause: stale run discarded before decide()." });
    assert.match(second.text, /same text as/);
    assert.equal(second.details.duplicateOf, first.details.id);
    assert.equal((await claimed()).length, 0, "the duplicate must not queue a second send");
  });

  it("routes a correction into the thread of the post it corrects", async () => {
    await humanTurn("post this in-thread");
    const original = await post({ space: "spaces/sp1", thread: "spaces/sp1/threads/t77777", text: "Fleet is pinned at b464af1." });
    assert.match(original.text, /Queued|Posted/);
    const correction = await post({ space: "spaces/sp1", reason: "correction", corrects: original.details.id, text: "Correction: pinned at 05fe9cc, not b464af1." });
    assert.match(correction.text, /Queued|Posted|thread/);
    const items = await claimed();
    const threaded = items.filter((i) => i.thread === "spaces/sp1/threads/t77777");
    assert.equal(threaded.length, 2, "both the post and its correction belong in the same thread");
    assert.equal(threaded[1].reason, "correction");
  });

  it("refuses a correction that names nothing, instead of opening a new root claim", async () => {
    await humanTurn("correct something");
    const r = await post({ space: "spaces/sp1", reason: "correction", text: "Actually the earlier number was wrong." });
    assert.match(r.text, /refused by the publish gate/);
    assert.match(r.text, /names what it corrects/);
    assert.equal((await claimed()).length, 0);
  });

  it("sends a post as soon as the gate authorizes it, without waiting for a human turn", async () => {
    await pulseTurn();
    const posted = await post({ space: "spaces/sp1", text: "9 pods restarted, none of them verified." });
    assert.match(posted.text, /Queued/);
    const items = await claimed();
    assert.equal(items.length, 1, "nothing waits for the next human turn");
    assert.equal(items[0].text, "9 pods restarted, none of them verified.");
    await humanTurn("anything I should know?");
    assert.equal((await claimed()).length, 0, "a human turn adds nothing to a queue that has already gone out");
  });

  it("refuses correction wording from a machine turn that names no target, then stops arguing", async () => {
    // The point of this rule is adoption: 21 of the 36 posts in the pinned window opened like a correction and
    // not one passed `corrects:`, so an optional argument was a feature that never fired.
    await pulseTurn();
    const first = await post({ space: "spaces/sp1", text: "**Correction to my last post: the restart count was wrong.**" });
    assert.match(first.text, /refused by the publish gate/);
    assert.match(first.text, /corrects:/);
    assert.equal(first.details.ok, false);
    assert.equal((await claimed()).length, 0);
    const second = await post({ space: "spaces/sp1", text: "**Correction again: it was 3 restarts, not 4.**" });
    assert.match(second.text, /refused by the publish gate/);
    // Third one in the same session gets through with a note: the cap exists so a post that merely *sounds*
    // like a correction cannot be stranded by a regex.
    const third = await post({ space: "spaces/sp1", text: "**Correction to both: the pods restarted 3 times, not 4.**" });
    assert.doesNotMatch(third.text, /refused by the publish gate/);
    assert.match(third.details?.note || "", /unthreaded/, "the note says what the gate gave up enforcing");
  });
  it("makes the refusal completable in one call with the handle a post returns", async () => {
    // The handle `corrects:` asks for has to be visible in the earlier post's own result, or the rule is a
    // dead end - which is the gap pi-ed's 9a6441a cannot close, since compaction never sees a post id.
    await humanTurn("post the fleet pin");
    const original = await post({ space: "spaces/sp1", thread: "spaces/sp1/threads/t88888", text: "Fleet pinned at b464af1." });
    const id = original.details.id;
    assert.match(original.text, new RegExp(`\\(id ${id}\\)`), "the result must show the handle");
    await pulseTurn();
    const text = `Pin check ${nextMarker()}: the fleet is at 05fe9cc, not b464af1.`;
    const r = await post({ space: "spaces/sp1", reason: "correction", corrects: id, text });
    assert.equal(r.details.ok, true, r.text);
    assert.equal(r.details.reason, "correction");
    const items = await claimed();
    assert.equal(items.find((i) => i.text === text)?.thread, "spaces/sp1/threads/t88888", "the correction inherits the corrected post's thread from its outbox id alone");
  });
  it("overrides a machine turn that claims reason human", async () => {
    await pulseTurn();
    const r = await post({ space: "spaces/sp1", reason: "human", text: "Deploy finished." });
    // "Deploy finished." carries no figure, so the figure flag travels with it; the point is it never was human.
    assert.equal(r.details.reason, "peer");
    assert.equal(r.details.origin, "pulse");
    const items = await claimed();
    assert.equal(items.find((i) => i.text === "Deploy finished.")?.reason, "peer", "the recorded reason is the measured one");
  });
});
