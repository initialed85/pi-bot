/**
 * outbox-journal.integration.test.ts - the publish gate's memory has to outlive the process that made it.
 *
 * The outbox array is where a `held` post waits, where the 5-minute dedupe window looks, and where a
 * `corrects:` handle resolves. Before this file, all three died on a gateway reload - `pi update --extensions`,
 * a roll, a pod restart - so a hold with a 6 h lifetime became nothing, a duplicate went unsuppressed, and an
 * agent was told to name an id that no longer existed. Measured the morning this was written: two corrections
 * refused for want of a handle that had died with the pod.
 *
 * So the journal is append-only JSON lines and the array is rebuilt from it at activation. Three properties are
 * worth testing, and each one needs a second boot against the same file, which is what `restart` does below:
 *
 * 1. A hold survives, and still releases on a human turn - restart must cost a delay, not the post.
 * 2. The dedupe window and the delivered history survive with it.
 * 3. A post the bridge claimed but never acked is **not** re-sent. That state cannot be told apart from
 *    "delivered, ack lost", and a second notification on a phone is worse than a retry that never happened.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { bootGateway, type Gateway } from "./outbox-harness.ts";

const FILE = join(mkdtempSync(join(tmpdir(), "pi-outbox-journal-")), "outbox.jsonl");
let port = 18111;
let gw: Gateway | undefined;
/** The id of the post the first test held, so the dedupe test can name the entry it collapsed into. */
let firstId = "";

/** Boots a gateway against the same journal file, shutting the previous one down first. */
async function restart(name: string): Promise<Gateway> {
  if (gw) await gw.shutdown();
  // The journal path is read once per process, at module evaluation, so only the first boot's env matters for
  // it. The hold override is read per activation, so it is passed every time.
  gw = await bootGateway({
    port: port++,
    token: `journal-token-${name}`,
    name,
    env: { PI_CHAT_OUTBOX_FILE: FILE, PI_CHAT_HOLD_MS_PULSE: "600000" },
  });
  return gw;
}

before(async () => {
  await restart("boot-a");
});

after(async () => {
  if (gw) await gw.shutdown();
});

describe("outbox journal", () => {

  // Each case starts its own run: Pi settles the previous one, and the gateway's mixed-run rule depends on
  // that (an injection *inside* a run never fires agent_start, so an un-settled turn is a run still going).
  beforeEach(async () => {
    await gw!.endRun();
  });

  it("restores a held post across a restart and releases it on the next human turn", async () => {
    await gw!.pulseTurn();
    const held = await gw!.post({ space: "spaces/sp1", text: "A held claim that must not die with the process." });
    assert.equal(held.details.status, "held", `expected a hold, got ${held.text}`);
    assert.deepEqual(await gw!.claimed(), [], "a hold is not claimable, so it was never sent before the restart");
    const heldId = held.details.id;
    firstId = heldId;

    await restart("boot-b");

    const listing = await gw!.runCommand("chat-outbox");
    assert.match(listing, /from journal/, `the restored entry must say where it came from: ${listing}`);
    assert.match(listing, new RegExp(`^${heldId} held`, "m"), `the same id must still be held after the restart: ${listing}`);
    assert.match(listing, /of 10m/, `and still carry the clock of the hold it was given: ${listing}`);

    await gw!.humanTurn("did that post finally go out?");
    const sent = await gw!.claimed();
    assert.equal(sent.length, 1, "a human turn releases the hold that survived the restart");
    assert.equal(sent[0].text, "A held claim that must not die with the process.");
    // Acked here rather than via `drain()`: a second claim on an entry the first claim still holds is not due
    // until the claim lapses, so `drain()` after `claimed()` would quietly ack nothing and leave the entry
    // queued with an attempt on it - which is the exact state the next test wants to be about a different post.
    await gw!.api(`/v1/outbox/${sent[0].id}/ack`, { method: "POST", json: { ok: true, messageName: `spaces/sp1/messages/m-${sent[0].id}` } });
  });

  it("remembers what it already sent, so a restart does not reopen the dedupe window", async () => {
    const repeat = await gw!.post({ space: "spaces/sp1", text: "A held claim that must not die with the process." });
    assert.match(repeat.text, /duplicate|already/i, `the second copy must collapse into the first: ${repeat.text}`);
    assert.equal(repeat.details.duplicateOf, firstId, "and the entry it reports is the one that survived the restart, not a new one");
    assert.equal((await gw!.claimed()).length, 0, "and nothing new reaches the phone");
  });

  it("does not re-send a post the bridge claimed but never acked", async () => {
    await restart("boot-c");
    await gw!.humanTurn("say something new");
    const posted = await gw!.post({ space: "spaces/sp1", text: "Claimed by a bridge that died before it could ack." });
    // With no bridge in a harness, the tool's 6 s wait for an ack ends with the post still queued, and it says
    // so. That is the state a crash would be taken from.
    assert.ok(posted.details.id, `the post needs an id for the bridge to ack: ${posted.text}`);
    assert.equal(posted.details.queued, true, `expected a queued post, got ${posted.text}`);
    const claimed = await gw!.claimed();
    assert.equal(claimed.length, 1, "the bridge claims it once");
    // No ack: this is the crash window. The post is `queued` with attempts=1 and a claim on it.

    await restart("boot-d");

    assert.deepEqual(await gw!.claimed(), [], "a restart must not turn an unacked claim into a second notification");
    const listing = await gw!.runCommand("chat-outbox");
    assert.match(listing, /failed/, `the unacked post is reported as failed, not silently dropped: ${listing}`);
    assert.match(listing, /not re-sent/, `and says why, in words that survive the listing's truncation: ${listing}`);
    const delivered = listing.split("\n").find((l) => l.includes("A held claim that must not die"));
    assert.match(delivered || "", /delivered/, `the post that WAS acked stays delivered across a restart: ${delivered}`);
  });
});
