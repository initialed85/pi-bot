import assert from "node:assert/strict";
import { test } from "node:test";
import { bootGateway, type Gateway } from "./outbox-harness.ts";

let gw: Gateway | undefined;

/**
 * Ed's Chat message at 2026-12-10T11:56Z went into a compaction and came back as
 * `Extension "<runtime>" error: Cannot submit a prompt while compaction is in progress.`
 *
 * The refusal cannot be caught: `pi.sendUserMessage` routes the throw into `runner.emitError`
 * (agent-session.js:2910) and ExtensionAPI does not expose `runner.onError`, so there is no catch to write.
 * The only handling available is to ask the session whether it will take a prompt *before* sending - and
 * `ctx.isIdle()` (`!runActive && !compacting`) is the one probe that covers both windows Pi refuses in.
 *
 * The shape that was lost is a compaction with no run attached: `busy` stays false because there is no run to
 * be busy in, so the guard built on it fell through to a plain send.
 */
test("a Chat message that arrives during a compaction waits in the queue instead of being refused", async () => {
  gw = await bootGateway({ port: 8294, token: "compaction-queue-test", name: "compaction-queue" });

  gw.setIdle(false);
  const posted = await gw.api("/v1/prompt", {
    method: "POST",
    json: { id: "c0ffee0000000001", text: "so we do need to fix something though I think", space: "spaces/m4d90aAAAAE" },
  });
  assert.equal(posted.status, 202);
  assert.equal(posted.json?.queued, true, `nothing may be sent into a refusal: ${JSON.stringify(posted.json)}`);
  assert.equal(gw.sentToUser.length, 0, `a send here is the lost message: ${JSON.stringify(gw.sentToUser)}`);
  const held = (await gw.api("/v1/turns/c0ffee0000000001")).json;
  assert.equal(held.status, "queued", `the bridge needs to see it waiting, not running: ${JSON.stringify(held)}`);

  // The queue drains when the context is rewritten again; `session_compact` is Pi's end event.
  gw.setIdle(true);
  await gw.fire("session_compact", {});
  assert.equal(gw.sentToUser.length, 1, `the held message should go out once compaction ends: ${JSON.stringify(gw.sentToUser)}`);
  assert.match(JSON.stringify(gw.sentToUser[0]), /fix something/, "and it should be this person's message");
  const running = (await gw.api("/v1/turns/c0ffee0000000001")).json;
  assert.equal(running.status, "running", `it is the live turn now: ${JSON.stringify(running)}`);
});

test("a steer still folds into a run that is streaming, and only a compaction turns it into a queue", async () => {
  // Busy with a run attached is the case that already worked: the message joins the run rather than
  // waiting for it, which is what makes mid-run Chat messages feel like they were heard.
  await gw!.fire("agent_start", {});
  gw!.setIdle(false);
  const folded = await gw!.api("/v1/prompt", {
    method: "POST",
    json: { id: "c0ffee0000000002", text: "actually use the other branch", space: "spaces/m4d90aAAAAE", deliverAs: "steer" },
  });
  assert.equal(folded.status, 202);
  assert.equal(folded.json?.folded, true, `a steer joins a streaming run: ${JSON.stringify(folded.json)}`);
  assert.equal(folded.json?.queued, false, "a folded steer is not queued");

  // The same session state, but the run is over and a compaction owns the context: now it queues.
  await gw!.fire("agent_end", {});
  await gw!.fire("agent_settled", {});
  await gw!.fire("session_before_compact", {});
  const queued = await gw!.api("/v1/prompt", {
    method: "POST",
    json: { id: "c0ffee0000000003", text: "and one more thing", space: "spaces/m4d90aAAAAE" },
  });
  assert.equal(queued.json?.queued, true, `a compaction owns the session: ${JSON.stringify(queued.json)}`);
  assert.equal(queued.json?.compacting, true, "and the caller is told why, so it can wait rather than retry");

  await gw!.fire("session_compact", {});
});

test("shutdown", async () => {
  await gw?.shutdown();
});