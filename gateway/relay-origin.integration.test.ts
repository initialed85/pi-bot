import assert from "node:assert/strict";
import { test } from "node:test";
import { bootGateway, type Gateway } from "./outbox-harness.ts";

let gw: Gateway | undefined;

test("a Chat prompt is a human turn from the moment the bridge posts it", async () => {
  gw = await bootGateway({
    port: 8293,
    token: "relay-origin-test",
    name: "relay-origin",
  });
  const r = await gw!.api("/v1/prompt", {
    method: "POST",
    json: {
      id: "abcd1234ef567890",
      text: "Where did we land on the Minecraft thing?",
      space: "spaces/qi7VbgAAAAE",
    },
  });
  assert.equal(r.status, 202);
  const turn = (await gw!.api("/v1/turns/abcd1234ef567890")).json;
  // This has to hold WITHOUT a message_start event: the bridge's own prompt id is claimed by the POST
  // handler, and the marker path in message_start returns early for exactly that reason. A gate that only
  // worked after a synthetic event would be testing the harness.
  assert.equal(turn.origin, "human", `the bridge needs 'human' to relay against: ${JSON.stringify(turn)}`);
  assert.notEqual(turn.mixed, true, "one prompt from one person is not a mixed run");
});

test("a checkpoint restatement does not re-decide who opened the run", async () => {
  // The exact shape from the transcript: no agent_start, a guessed turnOrigin in details, and the text is a
  // note about the run rather than a wake. Treating it as an origin was the whole of the DM silence.
  await gw!.customEntry("pi-team-room-checkpoint", "Your current checkpoint:\n- [auto] [pi-chat:cf8ef81d95254148] an old note", {
    broadcasts: false,
    pulseChanged: false,
    attached: false,
    restatesCheckpoint: true,
    turnOrigin: "pulse",
    noReplyOk: true,
  });
  const turn = (await gw!.api("/v1/turns/abcd1234ef567890")).json;
  assert.equal(turn.origin, "human", `a checkpoint injection must not make a person's turn machine work: ${JSON.stringify(turn)}`);
  assert.notEqual(turn.mixed, true, "an informational injection is not a second audience for the final block");
  // The post gate reads the same field, so this is where a mixed-run hold would have been wrong.
  // The HTTP surface answers at once; the tool waits a few seconds for a bridge ack this suite has no.
  const posted = await gw!.api("/v1/outbound", {
    method: "POST",
    json: {
      space: "spaces/qi7VbgAAAAE",
      text: "the back bank leads by one minute",
      reason: "human",
    },
  });
  assert.equal(posted.json?.status, "queued", `a clean human run posts: ${JSON.stringify(posted.json)}`);
  assert.equal(posted.json?.origin, "human");
  assert.notEqual(posted.json?.gateOrigin, "peer", "a clean run is gated as itself");
  await gw!.drain();
});

test("a wake that lands on a human turn is marked mixed, and the person keeps their origin", async () => {
  await gw!.peerTurn("home-ops: the pin is wrong");
  const turn = (await gw!.api("/v1/turns/abcd1234ef567890")).json;
  assert.equal(turn.mixed, true, "one final block cannot answer both the person and the teammate");
  // The run exists because a person asked. Demoting it to the wake's label is what silenced the DM above,
  // and the room no longer needs that demotion to stay quiet: `mixed` carries the decision.
  assert.equal(turn.origin, "human", `origin should say who opened the run: ${JSON.stringify(turn)}`);
  // An unprompted post from a mixed run still cannot claim the human pass - in a room there is no guarantee
  // the block is for the person.
  const posted = await gw!.post({
    space: "spaces/qi7VbgAAAAE",
    text: "prose with no measurement in it",
    reason: "human",
  });
  assert.equal(posted.details.status, "held", `a mixed run's unprompted post is gated: ${posted.text}`);
  assert.equal(posted.details.origin, "human", "the record keeps the measured origin rather than the gate's stand-in");
  assert.match(posted.text, /gated as peer|machine wake/i, `and says which rule fired: ${posted.text}`);
  // A held post is not claimable, so this reads the listing an operator would read. The hold must die on the
  // machine clock (90 min), not wait a day behind the one human turn in a hundred this session gets.
  const listing = await gw!.runCommand("chat-outbox");
  assert.match(listing, /held /, `the held post is listed: ${listing}`);
  assert.match(listing, /of 1h30/, `a mixed run's hold uses the machine lifetime: ${listing}`);
  assert.match(listing, /machine wake/i, `and the record says why: ${listing}`);
  await gw!.drain();
});

test("a run nobody in Chat asked about says so on its own", async () => {
  await gw!.fire("agent_settled", {});
  await gw!.peerTurn("rooter: your figure is wrong");
  const turns = (await gw!.api("/v1/turns")).json.turns;
  const machine = turns.find((t: any) => t.origin === "peer" && t.id !== "abcd1234ef567890");
  assert.ok(machine, `expected a peer-origin turn in ${JSON.stringify(turns.map((t: any) => [t.id, t.origin, t.mixed]))}`);
  assert.notEqual(machine.mixed, true, "nothing of a person's is in this run, so the relay rule has one case to match");
  assert.equal(machine.source, "pane", "a wake opens its own run rather than adopting the human turn's id");
});

test("shutdown", async () => {
  await gw?.shutdown();
});
