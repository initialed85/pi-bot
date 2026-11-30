/**
 * publish-policy.integration.test.ts - the gate, driven through the real extension.
 *
 * The unit tests prove the rules compute. This proves the rules are actually wired to `chat_post`: origin
 * comes from the running turn, a peer figure with nothing behind it is held instead of posted, a correction
 * lands in a thread, an identical retry collapses, and a human turn releases what was held.
 *
 * It boots the extension against a stub Pi, with no bridge and no Chat: the outbox is the seam. `takeOutbox`
 * (GET /v1/outbox) is what the bridge would have claimed, so "posted" here means "would have reached Ed's
 * phone", and "held" means "did not".
 *
 * Run: npm test
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

// The gateway reads PI_CHAT_GATEWAY_* at module evaluation, so the environment has to be set before the
// import. A static import would inherit this pod's real gateway settings (port 8090, already bound).
const PORT_UNUSED_BY_ANYTHING = 18099;

type Handler = (event: any, ctx: any) => Promise<any> | any;

const PORT = PORT_UNUSED_BY_ANYTHING;
const TOKEN = "integration-token";

// The extension is inert without a token, and binds loopback by default.
process.env.PI_CHAT_GATEWAY = "1";
process.env.PI_CHAT_GATEWAY_TOKEN = TOKEN;
process.env.PI_CHAT_GATEWAY_PORT = String(PORT);
process.env.PI_CHAT_GATEWAY_BIND = "127.0.0.1";

const handlers = new Map<string, Handler>();
const tools = new Map<string, any>();
const commands = new Map<string, any>();
const sent: Array<{ text: string; opts?: any }> = [];

const ctx = {
  isIdle: () => true,
  abort: () => {},
  hasPendingMessages: () => false,
  ui: { notify: () => {} },
  model: { id: "test-model", provider: "test" },
  getContextUsage: () => ({ tokens: 1000, contextWindow: 131072 }),
};

const stubPi = {
  on(name: string, fn: Handler) {
    handlers.set(name, fn);
    return () => handlers.delete(name);
  },
  registerTool(def: any) {
    tools.set(def.name, def);
  },
  registerCommand(name: string, def: any) {
    commands.set(name, def);
  },
  sendUserMessage(text: string, opts?: any) {
    sent.push({ text, opts });
  },
  getCommands() {
    return [];
  },
  getSessionFile: () => undefined,
  getSessionName: () => "integration",
};

const activate = (await import("./index.ts")).default;

async function fire(name: string, event: any) {
  const fn = handlers.get(name);
  assert.ok(fn, `no handler for ${name}`);
  await fn(event, ctx);
}

async function api(path: string, init?: RequestInit & { json?: any }) {
  const response = await fetch(`http://127.0.0.1:${PORT}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...(init?.headers || {}) },
    body: init?.json !== undefined ? JSON.stringify(init.json) : init?.body,
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

async function post(args: any) {
  const tool = tools.get("chat_post");
  assert.ok(tool, "chat_post is not registered");
  const result = await tool.execute("call-1", args, undefined, undefined, ctx);
  return { text: result.content?.[0]?.text || "", details: result.details || {} };
}

async function claimed(): Promise<any[]> {
  const r = await api("/v1/outbox");
  return r.body.items || [];
}

/**
 * A claim without an ack only lapses after 30 s and comes back, so clearing the queue between cases has to
 * finish the bridge's job rather than just take the items.
 */
async function drain(): Promise<void> {
  for (const item of await claimed()) {
    await api(`/v1/outbox/${item.id}/ack`, { json: { ok: true, messageName: `spaces/test/messages/${item.id}` } });
  }
}

let humanTurns = 0;
/** Each human turn needs its own bridge turn id; the gateway folds a repeat of one onto the earlier turn. */
function nextMarker() {
  humanTurns++;
  return `abc1234${humanTurns}`;
}

beforeEach(async () => {
  // The outbox is module state, and a hold is released by the next human turn - which is the behaviour under
  // test, so each case starts by finishing off what the last one left behind.
  await drain();
});

/** A run started by an ambient pulse: nobody asked anything. */
async function pulseTurn(text = "Team pulse (machine-wide shared context): - pi-ed (idle)") {
  await fire("agent_start", {});
  await fire("message_start", { message: { role: "user", customType: "pi-team-room-pulse", content: [{ type: "text", text }] } });
}

/** A tool call whose result is a real measurement from a running process. */
async function measured(toolCallId: string, command: string, output: string) {
  await fire("tool_execution_start", { toolCallId, toolName: "bash", args: { command } });
  await fire("tool_execution_end", { toolCallId, toolName: "bash", isError: false, result: { content: [{ type: "text", text: output }] } });
}

async function humanTurn(text: string) {
  await fire("agent_start", {});
  await fire("message_start", { message: { role: "user", content: [{ type: "text", text: `[pi-chat:${nextMarker()}] initialed85 _ <e@example.com>: ${text}` }] } });
}

before(async () => {
  activate(stubPi as any);
  await fire("session_start", { reason: "startup", info: { name: "integration" } });
  // The server starts on session_start; give the listener a tick.
  await new Promise((r) => setTimeout(r, 120));
});

after(async () => {
  await fire("session_shutdown", {});
});

describe("chat_post publish gate", () => {
  it("holds a pulse-origin post whose figure this turn did not measure", async () => {
    await pulseTurn();
    const r = await post({ space: "spaces/sp1", text: "581 warm spends fleet-wide over 24h." });
    assert.match(r.text, /Held in the outbox, NOT posted/);
    assert.equal(r.details.status, "held");
    assert.equal(r.details.origin, "pulse");
    assert.equal(r.details.reason, "peer");
    assert.deepEqual((await claimed()).length, 0, "a held post must never reach the bridge");
  });

  it("holds the same post even when the number exists in its own transcript grep", async () => {
    // The 581 case exactly: a grep did print 581, but what it counted was the agent's own prose.
    await pulseTurn();
    await measured("c1", "grep -c cache_warm /root/.pi/agent/sessions/--workspace-rooter--/2026-11-27.jsonl", "581");
    const r = await post({ space: "spaces/sp1", text: "581 warm spends." });
    assert.equal(r.details.status, "held");
    assert.match(r.details.holdReason, /not produced by this turn/);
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
    // The two pulse posts held earlier in this file are still sitting in the outbox: this human turn is the
    // moment they go out, so the claim returns them as well. That is the release rule, asserted below.
    await humanTurn("what is the warm spend count?");
    const r = await post({ space: "spaces/sp1", text: "The bar is 138,000 tokens for opus." });
    assert.match(r.text, /Queued|Posted/);
    const items = await claimed();
    const mine = items.find((i) => i.text === "The bar is 138,000 tokens for opus.");
    assert.equal(mine?.reason, "human", `expected a human post, got ${JSON.stringify(items.map((i) => `${i.reason}/${i.origin}`))}`);
    assert.ok(items.filter((i) => i.reason === "peer").length >= 1, "the held posts from the pulse turns are released by this human turn");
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

  it("releases a held post when a human turn arrives", async () => {
    await pulseTurn();
    const held = await post({ space: "spaces/sp1", text: "9 pods restarted, none of them verified." });
    assert.equal(held.details.status, "held");
    assert.equal((await claimed()).length, 0);
    await humanTurn("anything I should know?");
    const items = await claimed();
    assert.equal(items.length, 1, "the hold is a delay, not a loss");
    assert.equal(items[0].text, "9 pods restarted, none of them verified.");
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
    // "Deploy finished." carries no figure, so under hold mode it is held; the point is it never became human.
    assert.equal(r.details.reason, "peer");
    assert.equal(r.details.origin, "pulse");
    assert.equal((await claimed()).length, 0);
  });
});
