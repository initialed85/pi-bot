/**
 * publish-hold.integration.test.ts - how long a hold lives, and what the outbox says when it runs out.
 *
 * The lifetime is per origin (`holdLifetimeMs`: 90 min for peer/pulse/resume, 6 h for schedule, a day for a
 * figure a person asked for) because the only thing that releases a hold is a human turn, and the pinned
 * baseline window had 1 human turn in 106. Left at a day, a held post about "before Ed decides on warming"
 * arrives after the decision - the behaviour we set out to remove, deferred by 24 hours. So the lifetime is
 * short enough that a stale claim dies instead of queueing up, and it is overridable per origin, which is
 * what makes it testable at all: 90 minutes cannot be waited out in a suite.
 *
 * Boots its own gateway, on its own port, with `PI_CHAT_HOLD_MS_PULSE=250`.
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { bootGateway, type Gateway } from "./outbox-harness.ts";

const LIFETIME_MS = 250;

let gw: Gateway;
const post = (args: any) => gw.post(args);
const claimed = () => gw.claimed();
const pulseTurn = (text?: string) => gw.pulseTurn(text);
const humanTurn = (text: string) => gw.humanTurn(text);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  // A 90-minute hold cannot be waited out in a suite, so this file drives the per-origin override - the same
  // knob an operator uses to shorten peer holds during an incident.
  gw = await bootGateway({ port: 18098, token: "hold-token", name: "hold", env: { PI_CHAT_HOLD_MS_PULSE: String(LIFETIME_MS) } });
});

after(async () => {
  await gw.shutdown();
});

describe("hold lifetime", () => {

  // Each case starts its own run: Pi settles the previous one, and the gateway's mixed-run rule depends on
  // that (an injection *inside* a run never fires agent_start, so an un-settled turn is a run still going).
  beforeEach(async () => {
    await gw.endRun();
  });

  it("expires a pulse hold whose lifetime has passed rather than flushing it onto the next human turn", async () => {
    await pulseTurn();
    const held = await post({ space: "spaces/sp1", text: "Something nobody asked about, with no measurement." });
    assert.equal(held.details.status, "held");
    assert.match(held.text, /of 250ms, \d+ms left/, `the hold must state its own clock: ${held.text}`);
    await sleep(LIFETIME_MS + 200);
    await humanTurn("anything waiting?");
    assert.deepEqual((await claimed()).length, 0, "a hold past its lifetime is stale, not news");
    const listing = await gw.runCommand("chat-outbox");
    assert.match(listing, /\bexpired\b/, `the outbox listing must show it expired: ${listing}`);
    assert.match(listing, /no human-origin turn to release it within 250ms, the pulse-origin hold lifetime/, `and say whose lifetime it hit: ${listing}`);
  });

  it("keeps a hold that is still inside its lifetime", async () => {
    await pulseTurn();
    const held = await post({ space: "spaces/sp1", text: "A claim that is still fresh, unmeasured." });
    assert.equal(held.details.status, "held");
    await humanTurn("now what?");
    const items = await claimed();
    assert.equal(items.length, 1, "inside the window, the hold is a delay, not a loss");
    assert.equal(items[0].text, "A claim that is still fresh, unmeasured.");
  });
});
