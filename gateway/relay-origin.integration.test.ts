import assert from "node:assert/strict";
import { test } from "node:test";
import { bootGateway, type Gateway } from "./outbox-harness.ts";

/**
 * The signals the bridge needs to decide whether a run's final block may be posted into a space.
 *
 * What this is about (pi-bot bridge, 2026-12-01T03:53:58Z): a room question from Amy settled with 601
 * characters of internal closure prose, because the run that picked her queued message up had started for a
 * home-ops wake. The bridge cannot read intent, so the gateway has to state two things it CAN measure: who
 * started the run, and whether that run also carried a person's message.
 */
let gw: Gateway | undefined;

test("a Chat prompt is a human turn from the moment the bridge posts it", async () => {
  gw = await bootGateway({ port: 8293, token: "relay-origin-test", name: "relay-origin" });
  const r = await gw!.api("/v1/prompt", {
    method: "POST",
    json: { id: "abcd1234ef567890", text: "Where did we land on the Minecraft thing?", space: "spaces/qi7VbgAAAAE" },
  });
  assert.equal(r.status, 202);
  const turn = (await gw!.api("/v1/turns/abcd1234ef567890")).json;
  // This has to hold WITHOUT a message_start event: the bridge's own prompt id is claimed by the POST
  // handler, and the marker path in message_start returns early for exactly that reason. A gate that only
  // worked after a synthetic event would be testing the harness.
  assert.equal(turn.origin, "human", `the bridge needs 'human' to relay against: ${JSON.stringify(turn)}`);
  assert.notEqual(turn.mixed, true, "one prompt from one person is not a mixed run");
});

test("a wake that lands on a human turn is marked mixed, and stays auditable", async () => {
  await gw!.peerTurn("home-ops: the pin is wrong");
  const turn = (await gw!.api("/v1/turns/abcd1234ef567890")).json;
  assert.equal(turn.mixed, true, "one final block cannot answer both the person and the teammate");
  // Last write wins, because `chat_post` measures the reason a post may claim against the same field: a
  // mixed run is not a turn a person asked about.
  assert.equal(turn.origin, "peer", `origin should say what the run was really serving: ${JSON.stringify(turn)}`);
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
