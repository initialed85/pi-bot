/**
 * outbox-harness.ts - boots the chat gateway extension against a stub Pi, with no bridge and no Chat.
 *
 * The outbox is the only seam an integration test needs: `GET /v1/outbox` is what the bridge would have
 * claimed, so "claimed" here means "would have reached Ed's phone". Three suites use
 * this (the publish gate, the autonomous outbox and the journal), and they differ only in port and
 * environment - which is the reason it is shared rather than copied: the second copy of a 70-line harness is
 * where a fix to one suite stops reaching the other.
 *
 * Not a test file, so `npm test` does not pick it up; only imported by the integration suites.
 */

import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

type Handler = (event: any, ctx: any) => Promise<any> | any;

export interface Gateway {
  fire(name: string, event: any): Promise<void>;
  api(path: string, init?: RequestInit & { json?: any }): Promise<{ status: number; json?: any }>;
  /** Call chat_post the way Pi does, and flatten the result the way a model sees it. */
  post(args: any): Promise<{ text: string; details: any }>;
  /** What the bridge would be sending now. */
  claimed(): Promise<any[]>;
  /** Claim and ack everything queued, so a case starts from an outbox with nothing queued. */
  drain(): Promise<void>;
  /** A turn started by pi-team-room's ambient pulse. */
  pulseTurn(text?: string): Promise<void>;
  /** A turn started by a peer message. */
  peerTurn(text?: string): Promise<void>;
  /** A turn started by a human's Chat message, carrying the bridge's turn marker. */
  humanTurn(text: string): Promise<void>;
  /** A turn with no message at all - the pane. */
  paneTurn(): Promise<void>;
  /**
   * An entry injected into a run that is already going - no agent_start - with `details` that may carry a
   * guessed `turnOrigin`. pi-team-room's checkpoint restatement looks exactly like this, and it is what
   * dropped a person's DM answer (bridge log 2026-12-01T09:38:41Z, turn c8c833544ce0cf20, origin=pulse).
   */
  customEntry(customType: string, text?: string, details?: Record<string, unknown>): Promise<void>;
  /**
   * The previous run ending. Pi fires `agent_settled` between runs and the gateway drops `active` with it, so
   * a suite that starts several turns in one gateway without this is describing a shape the runtime cannot
   * produce: a wake landing on a run that never ended.
   */
  endRun(): Promise<void>;
  /** A tool call whose result is a real measurement from a running process. */
  measured(toolCallId: string, command: string, output: string): Promise<void>;
  /**
   * Move the stub session between idle and busy. Pi's `isIdle()` is `!runActive && !compacting`, so this is
   * the one knob that covers both windows in which Pi refuses a prompt - and a suite that leaves it pinned
   * to `true` can never see the gateway's queueing path run at all.
   */
  setIdle(idle: boolean): void;
  /** Unique text per call, so a case cannot collide with a real post or with another case. */
  marker(): string;
  runCommand(name: string, args?: string): Promise<string>;
  shutdown(): Promise<void>;
  notices: string[];
  sentToUser: Array<{ text: string; opts?: any }>;
}

export async function bootGateway(opts: { port: number; token: string; name: string; env?: Record<string, string> }): Promise<Gateway> {
  process.env.PI_CHAT_GATEWAY = "1";
  process.env.PI_CHAT_GATEWAY_TOKEN = opts.token;
  process.env.PI_CHAT_GATEWAY_PORT = String(opts.port);
  process.env.PI_CHAT_GATEWAY_BIND = "127.0.0.1";
  for (const [k, v] of Object.entries(opts.env || {})) process.env[k] = v;
  // Never let a suite write the journal the real gateway uses. It is a per-checkout path, the module reads it
  // once at import, and 387 fake `spaces/sp1` records from earlier suites prove what happens otherwise: the
  // next boot restores them as if they were posts somebody made.
  if (!process.env.PI_CHAT_OUTBOX_FILE) {
    process.env.PI_CHAT_OUTBOX_FILE = join(mkdtempSync(join(tmpdir(), "pi-gateway-test-")), "outbox.jsonl");
  }

  const handlers = new Map<string, Handler>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const notices: string[] = [];
  const sentToUser: Array<{ text: string; opts?: any }> = [];

  // Mutable, because the gateway's compaction guard asks the session directly rather than trusting events.
  let idle = true;
  const ctx = {
    isIdle: () => idle,
    abort: () => {},
    hasPendingMessages: () => false,
    ui: { notify: (text: string) => notices.push(text) },
    model: { id: "test-model", provider: "anthropic" },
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
    sendUserMessage(text: string, o?: any) {
      sentToUser.push({ text, opts: o });
    },
    getCommands: () => [],
    getSessionFile: () => undefined,
    getSessionName: () => opts.name,
  };

  // The gateway reads PI_CHAT_GATEWAY_* at module evaluation, which is why the environment is set above and
  // the import is dynamic: a static import would inherit this pod's real settings (port 8090, already bound).
  const activate = (await import("./index.ts")).default;
  activate(stubPi as any);

  let marker = 0;
  const nextMarker = () => `t-${++marker}`;

  async function fire(name: string, event: any) {
    const fn = handlers.get(name);
    if (fn) await fn(event, ctx);
  }

  async function api(path: string, init?: RequestInit & { json?: any }) {
    const body = init?.json === undefined ? undefined : JSON.stringify(init.json);
    const res = await fetch(`http://127.0.0.1:${opts.port}${path}`, {
      ...init,
      body,
      headers: { authorization: `Bearer ${opts.token}`, ...(body ? { "content-type": "application/json" } : {}), ...(init?.headers || {}) },
    });
    return { status: res.status, json: await res.json().catch(() => undefined) };
  }

  async function post(args: any) {
    const r = await tools.get("chat_post").execute(nextMarker(), args, new AbortController().signal, undefined, ctx);
    return { text: (r.content || []).map((c: any) => c.text).join("\n"), details: r.details };
  }

  async function claimed(): Promise<any[]> {
    return (await api("/v1/outbox", { method: "GET" })).json?.items || [];
  }

  async function drain(): Promise<void> {
    // A read-only listing, so a drain never puts an entry back into the bridge's claim window: an entry
    // that is still claimable is acked here, so the next case starts from an empty outbox.
    const listing = (await api("/v1/outbox?list=1", { method: "GET" })).json?.items || [];
    for (const item of listing) {
      if (item.status !== "queued") continue;
      await api(`/v1/outbox/${item.id}/ack`, { method: "POST", json: { ok: true, messageName: `spaces/sp1/messages/m-${item.id}` } });
    }
  }

  // Pi's own shape: customType rides on the message, the text is in content[], and the run opens with
  // agent_start. Getting this wrong is silent - the turn keeps an "unknown" origin - which is why it lives
  // here once instead of in each suite.
  function machineTurn(customType: string, text: string, turnOrigin?: string) {
    return (async () => {
      await fire("agent_start", {});
      await fire("message_start", { message: { role: "user", customType, ...(turnOrigin ? { turnOrigin } : {}), content: [{ type: "text", text }] } });
      await fire("turn_start", {});
    })();
  }

  await fire("session_start", { reason: "startup", info: { name: opts.name } });
  // The HTTP server starts on session_start; give the listener a tick.
  await new Promise((r) => setTimeout(r, 120));

  return {
    fire,
    api,
    post,
    claimed,
    drain,
    pulseTurn: (text = "Team pulse (machine-wide shared context): - pi-ed (idle)") => machineTurn("pi-team-room-pulse", text),
    peerTurn: (text = "woolworths-online-scraper: your figure is wrong") => machineTurn("pi-team-room-wake", text),
    humanTurn: (text: string) =>
      (async () => {
        await fire("agent_start", {});
        // The id has to stand alone inside the brackets: the gateway opens a human turn off
        // `[pi-chat:<id>]`, and the bridge's longer `sender=… turn=…` form is stripped upstream by the bridge
        // before Pi sees it, so this is what actually arrives.
        await fire("message_start", { message: { role: "user", content: [{ type: "text", text: `[pi-chat:${nextMarker()}] someone@example.com: ${text}` }] } });
        await fire("turn_start", {});
      })(),
    customEntry: (customType: string, text = "Your current checkpoint:\n- [auto] an old note", details: Record<string, unknown> = {}) =>
      fire("message_start", { message: { customType, content: text, details } }),
    endRun: () => fire("agent_settled", {}),
    paneTurn: () =>
      (async () => {
        await fire("agent_start", {});
        await fire("turn_start", {});
      })(),
    measured: async (toolCallId: string, command: string, output: string) => {
      await fire("tool_execution_start", { toolCallId, toolName: "bash", args: { command } });
      await fire("tool_execution_end", { toolCallId, toolName: "bash", isError: false, result: { content: [{ type: "text", text: output }] } });
    },
    marker: nextMarker,
    setIdle: (value: boolean) => {
      idle = value;
    },
    runCommand: async (name: string, args = "") => {
      notices.length = 0;
      await commands.get(name)?.handler(args, ctx);
      return notices.join("\n");
    },
    shutdown: () => fire("session_shutdown", {}),
    notices,
    sentToUser,
  };
}
