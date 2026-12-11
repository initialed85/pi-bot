/**
 * publish-autonomous.integration.test.ts - a post authorized by the gate goes out now, not on a human turn.
 *
 * The hold lifetime machinery is gone: nothing waits for a human to arrive, a peer post with unverified
 * figures is not held, and a mixed run's post is not held either. The figure rule is an audit flag on the
 * record - the post goes out and the flag says what was not measured.
 *
 * It boots the real extension against a stub Pi (`outbox-harness.ts`), with no bridge and no Chat: the
 * outbox is the seam. GET /v1/outbox is what the bridge would have claimed, so "would have reached the
 * phone" here means "claimed without a human turn".
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { bootGateway, type Gateway } from "./outbox-harness.ts";

let gw: Gateway;
const post = (args: any) => gw.post(args);
const claimed = () => gw.claimed();
const pulseTurn = (text?: string) => gw.pulseTurn(text);
const humanTurn = (text: string) => gw.humanTurn(text);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  gw = await bootGateway({ port: 18098, token: "autonomous-token", name: "autonomous" });
});

after(async () => {
  await gw.shutdown();
});

describe("autonomous outbox", () => {

  beforeEach(async () => {
    await gw.endRun();
  });

  it("queues a pulse-origin post whose figure this turn did not measure, and lets it through immediately", async () => {
    await pulseTurn();
    const r = await post({ space: "spaces/sp1", text: "9 pods restarted, none of them verified." });
    assert.match(r.text, /Queued/, `expected a queued post, got: ${r.text}`);
    assert.notEqual(r.details.status, "held", "a held post must not exist anymore");
    assert.match(r.text, /not produced by this turn/, `the figure flag travels with the post: ${r.text}`);
    const items = await claimed();
    assert.equal(items.length, 1, "nothing waits for a human turn");
    assert.equal(items[0].text, "9 pods restarted, none of them verified.");
    assert.equal(items[0].reason, "peer");
  });

  it("sends what a mixed run posts immediately, flagging that it was gated as machine work", async () => {
    await humanTurn("what was waiting?");
    await gw.peerTurn("home-ops: the pin is wrong");
    const r = await post({ space: "spaces/sp1", text: "home-ops says the fleet is pinned at 05fe9cc." });
    assert.match(r.text, /Queued/, `expected a queued post, got: ${r.text}`);
    assert.match(r.details.note || "", /machine wake/i, `the note records which rule fired: ${r.details.note}`);
    const items = await claimed();
    assert.equal(items.length, 1, "a mixed run's post goes out now");
    assert.equal(items[0].origin, "human", "the record keeps the measured origin");
    assert.equal(items[0].gateOrigin, "peer", "and what the gate treated it as");
  });

  it("a human turn does not release anything - the posts already went out", async () => {
    await pulseTurn();
    await post({ space: "spaces/sp1", text: "Numberless post without a measurement." });
    const before = await claimed();
    assert.equal(before.length, 1, "the pulse post was sent at call time");
    await humanTurn("anything to release?");
    const after = await claimed();
    assert.equal(after.length, 0, "nothing waits for the human turn");
  });

  it("a figure this turn measured is reported clean in the result", async () => {
    await pulseTurn();
    await gw.measured("c1", "kubectl logs pi-bot-bridge-0 --since=24h | grep -c 'queued outbound'", "36");
    const r = await post({ space: "spaces/sp1", text: "36 outbound posts in 24h." });
    assert.match(r.text, /Queued/, `expected a queued post, got: ${r.text}`);
    assert.doesNotMatch(r.text, /not produced by this turn/, `a measured figure is not flagged: ${r.text}`);
    const items = await claimed();
    assert.equal(items.length, 1);
    assert.equal(items[0].figures.matched[0], "36", "the figures flag carries the measured number");
  });
});
