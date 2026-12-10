// pi-chat-gateway: an HTTP front door for the Pi session it is loaded into.
//
// This is deliberately NOT `pi --mode rpc`. RPC spawns its own process, and the whole point of the
// Google Chat bridge is that the person in the ttyd pane and the person in the chat thread are
// talking to *one* brain: same session file, same context, same Escape key. So the control surface
// lives inside the session as an extension, and the bridge is just another client of it.
//
// The server runs in-process because everything it needs (`pi.sendUserMessage`, `ctx.abort()`,
// `ctx.isIdle()`) is only reachable from inside the Pi process. It starts on `session_start` - not
// from the factory - because extension factories also run in invocations that never open a session
// (pi --list-models, print mode), where a listening socket would be a leak.
//
// It is inert unless PI_CHAT_GATEWAY_TOKEN is set, which is what keeps it safe to have this package
// installed on agents that are not the Chat-facing one: no token, no listener. Bind defaults to
// loopback; the pod sets PI_CHAT_GATEWAY_BIND=0.0.0.0 and keeps the port inside the cluster
// (ClusterIP Service, no Ingress) with the bearer token as the only gate.
//
// Wire contract (all JSON, `Authorization: Bearer $PI_CHAT_GATEWAY_TOKEN` except /healthz):
//   GET  /healthz          liveness, unauthenticated
//   GET  /v1/state         session + busy/idle summary
//   GET  /v1/commands      slash commands available to /v1/command
//   POST /v1/prompt        {id?, text, images?, deliverAs?, user?, space?, replyTo?} -> {turnId, folded, queued}
//   POST /v1/abort         abort the active run
//   POST /v1/command       {name, args} -> run a slash command in this session
//   GET  /v1/turns         recent turns (newest first)
//   GET  /v1/turns/:id     one turn: status, streamed text, tool trail, final text, and the two fields the
//                          bridge's relay rule reads - `origin` (who started the run, measured, never asked)
//                          and `mixed` (a machine wake rode a person's run). An outbound entry also carries
//                          `gateOrigin`: what the publish gate treated the run as, which differs from
//                          `origin` only when mixed.
//   POST /v1/outbound      {space, thread?, text, reason?, corrects?} -> 202 {id, status}; queues an
//                         agent-initiated post for the bridge to send (the bridge is the only writer to
//                         Chat). `reason` is the enum human|schedule|peer|correction, and the gateway
//                         overrides it from the turn's real origin - see gateway/publish-policy.ts.
//   GET  /v1/outbox        bridge-only: claim everything queued (a claim lapses after 30s)
//   POST /v1/outbox/:id/ack {ok, messageName?, error?, permanent?}
//
// The outbox is journaled to $PI_CHAT_OUTBOX_FILE (default <cwd>/.local/outbox.jsonl) and replayed at
// activation, so a dedupe window and a `corrects:` handle survive `pi update --extensions`, a roll, or a pod
// restart. What is deliberately NOT replayed: a post the bridge had claimed but never acked comes back
// failed rather than queued, because that state is indistinguishable from a delivery whose ack died, and a
// second notification is worse than a lost retry. /v1/state reports {journal:{file,writable,records,restored}}.
//
// A post the gate authorizes goes to the outbox immediately and is sent by the bridge on its own clock.
// Nothing waits for a human turn: the publish gate no longer holds a post, it flags what a turn did not
// measure, and the bridge sends.
//
// The bridge polls /v1/turns/:id rather than holding an SSE stream. Polling survives a bridge
// restart (the turn is still there), needs no reconnect/resync logic, and Chat's own rate limits
// make sub-second progress updates pointless anyway.

import { randomUUID, timingSafeEqual } from "node:crypto";
import { appendFileSync, accessSync, constants, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { hostname } from "node:os";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  checkFigures,
  classifyOrigin,
  correctionNeedsHandle,
  corroborates,
  decideReason,
  duplicateOf,
  figuresOf,
  gateOrigin,
  isOriginNeutral,
  isPersonOrigin,
  looksLikeCorrection,
  resolveCorrection,
  type Origin,
  type Reason,
} from "./publish-policy.ts";

const VERSION = "0.1.0";
/**
 * Endpoint configuration, re-read at every activation rather than frozen at module evaluation. Pi evaluates an
 * extension module once per process and calls `activate` again on a reload, so a `const` here would keep the
 * first session's port forever - which is exactly how a second gateway bound 18111 while its test asked 18112,
 * and answered ECONNREFUSED instead of failing visibly. In production the environment does not change between
 * activations, so this reads the same values twice.
 */
let TOKEN = process.env.PI_CHAT_GATEWAY_TOKEN || "";
let PORT = Number(process.env.PI_CHAT_GATEWAY_PORT) || 8090;
let BIND = process.env.PI_CHAT_GATEWAY_BIND || "127.0.0.1";
function refreshEndpoint(): void {
  TOKEN = process.env.PI_CHAT_GATEWAY_TOKEN || "";
  PORT = Number(process.env.PI_CHAT_GATEWAY_PORT) || 8090;
  BIND = process.env.PI_CHAT_GATEWAY_BIND || "127.0.0.1";
}
const FORCE_OFF = process.env.PI_CHAT_GATEWAY === "0";
const MAX_BODY_BYTES = 32 * 1024 * 1024; // base64 images inlined in the prompt
const MAX_IMAGES = 8;
const TURN_CAP = 100;
const TOOL_TRAIL_CAP = 60;
const SUMMARY_CHARS = 240;

type TurnStatus = "queued" | "running" | "settled" | "aborted" | "error";

interface TurnInput {
  id: string;
  text: string;
  user?: string;
  space?: string;
  replyTo?: string;
  at: number;
  /** "chat" for prompts from the bridge, "pane" for a run a human started in the terminal. */
  source: "chat" | "pane";
}

interface ToolStep {
  id: string;
  name: string;
  phase: "start" | "end";
  summary?: string;
  isError?: boolean;
  at: number;
}

interface Turn {
  id: string;
  status: TurnStatus;
  inputs: TurnInput[];
  tools: ToolStep[];
  /** Text of the assistant message currently streaming. */
  streaming: string;
  /** Joined text of every assistant message this run produced, in order. */
  parts: string[];
  /** The last assistant message, which is normally the answer worth replying to. */
  last: string;
  /** The last assistant message that is actually prose; what the bridge may post. */
  answer?: string;
  /** Set when the final message was rejected as leaked tool-call markup, for the trail. */
  answerRejected?: string;
  /**
   * Who actually started this run. Measured, never asked: `chat_post` used to take the model's own word for
   * why it was speaking, and 28 of the 36 posts in the 24h sample said "manual" on a turn a peer wake or an
   * ambient pulse had started. Set from the bridge's turn token, or from Pi's `customType` on the message.
   */
  origin?: Origin;
  /** Pi's label for a machine-injected message (`pi-team-room-pulse`, `schedule-run`, …), kept so the
   *  origin stays auditable. */
  customType?: string;
  /**
   * True when one run carried both a person's Chat message and something nobody asked about (a peer wake, an
   * ambient pulse, a schedule, an auto-resume). Pi merges a queued Chat message into whatever run starts next,
   * so a single final block can only answer one of them. Measured 2026-12-01T03:53:58Z: Amy's room question
   * (`cd71411570e1e483`) settled with 601 chars of teammate-facing closure prose, because the run that picked
   * it up had started for a home-ops wake. The bridge reads this and stays quiet in a room rather than
   * guessing which half of the run the block was written for.
   */
  mixed?: boolean;
  /** Refusals of unthreaded correction wording in this run, so the argument is bounded per turn. */
  correctionRefusals?: number;
  /**
   * True while the turn is only a `pane` placeholder that `agent_start` opened before the first message
   * arrived - which is the normal order in Pi (agent_start, turn_start, then message_start). It distinguishes
   * "nobody had claimed this run yet" from "a person at the keyboard is running it", so a wake that *starts*
   * a run still owns its origin, while a wake that lands on a person's run only marks it mixed.
   */
  placeholder?: boolean;
  /** Turn-id fragments this message quoted from a bridge notice, newest run first. */
  refs?: string[];
  turns: number;
  createdAt: number;
  startedAt?: number;
  /**
   * When the low-level run ended. Pi can still auto-compact, retry, or pick up queued work after this,
   * so it is not the end of the turn - but the assistant's final message is written by then, and a chat
   * bridge that waits for `agent_settled` makes a human watch "working" for minutes over an answer that
   * already exists. The bridge delivers at this mark and corrects itself if the text later changes.
   */
  endedAt?: number;
  settledAt?: number;
  model?: string;
  error?: string;
  /** Prompt content held for a queued follow-up, sent only once the session is idle. */
  content?: any[];
}

/** `[pi-chat:<id>]` marker the bridge puts in every prompt so a user message can be traced back. */
const MARKER = /\[pi-chat:([A-Za-z0-9_-]{3,40})\]/g;

/**
 * `⟦pi-chat <hex>⟧` - the marker the bridge puts at the front of every notice it posts (see
 * internal/chatid). It never occurs in typed prose, which is what makes removing it from message text
 * safe. The bridge strips it and resolves it against its turn journal before Pi ever sees it; this is
 * the second line of defence, and it keeps the reference on the turn record so /status can say which
 * earlier turn a person was asking about.
 */
const TURN_TOKEN = /\u27e6pi-chat ([0-9a-fA-F]{4,40})\u27e7/g;

/** Space names Chat hands out: `spaces/AAAA…`, optionally with `/threads/AAAA…` on the end. */
const SPACE_NAME = /^spaces\/[A-Za-z0-9_-]{3,64}(\/threads\/[A-Za-z0-9_-]{3,64})?$/;

/** Outbound (agent-initiated) posts: how long a bridge claim stands, and how many times one post is
 *  retried before it is called a failure. */
/**
 * Where the outbox keeps itself across a restart, and how big it is allowed to get before it rewrites itself
 * from the live array. Append-only one-record-per-state-change, so replay is "last record for an id wins".
 *
 * It matters because the publish gate's memory lives in that array: the 5-minute dedupe window, the
 * `corrects:` handle and the figure verdict. Without a journal, a gateway reload - which is what
 * `pi update --extensions` and every roll does - silently drops the dedupe window and the figure verdict,
 * and leaves an agent holding a `corrects:` id that no longer means anything. Measured the morning this
 * was written: two corrections were refused for want of a handle that had died with the pod.
 */
const OUTBOX_FILE = process.env.PI_CHAT_OUTBOX_FILE || join(process.cwd(), ".local", "outbox.jsonl");
const OUTBOX_JOURNAL_MAX_BYTES = Number(process.env.PI_CHAT_OUTBOX_JOURNAL_MAX_BYTES ?? 4 << 20);
/** Records older than this are dropped on rewrite; a correction handle nobody has quoted in a week is history. */
const OUTBOX_JOURNAL_MAX_AGE_MS = Number(process.env.PI_CHAT_OUTBOX_JOURNAL_MAX_AGE_MS ?? 7 * 86_400_000);

let journalDirReady = false;
const journalState = { file: OUTBOX_FILE, ok: false, records: 0, restored: 0, error: "" as string };

/** journalAppend writes the entries whose state just changed. A journal failure never blocks a post. */
function journalAppend(entries: Outbound[]): string {
  if (!entries.length) return "";
  try {
    if (!journalDirReady) {
      mkdirSync(dirname(OUTBOX_FILE), { recursive: true });
      journalDirReady = true;
    }
    const now = Date.now();
    appendFileSync(OUTBOX_FILE, entries.map((o) => JSON.stringify({ recordedAt: now, entry: o }) + "\n").join(""));
    journalState.ok = true;
    journalState.error = "";
    return "";
  } catch (e: any) {
    journalState.ok = false;
    journalState.error = String(e?.message || e);
    return journalState.error;
  }
}

/**
 * journalLoad replays the file into the newest state of each id. A torn tail line is skipped, not fatal.
 *
 * It also reports the journal's writability, because /v1/state is the only place that says so and a boot
 * that cannot write its journal must not look healthy: journalState.ok starts false and only becomes true
 * after an append, so a fresh boot with a perfectly writable file reported `writable: false` while the
 * posts were silently losing their durability.
 */
function journalLoad(): Outbound[] {
  if (!existsSync(OUTBOX_FILE)) {
    journalState.ok = false;
    journalState.error = "";
    journalState.records = 0;
    return [];
  }
  try {
    accessSync(OUTBOX_FILE, constants.W_OK);
    journalState.ok = true;
    journalState.error = "";
  } catch (e: any) {
    journalState.ok = false;
    journalState.error = String(e?.message || e);
  }
  const raw = readFileSync(OUTBOX_FILE, "utf8");
  const byId = new Map<string, Outbound>();
  let records = 0;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: any;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const e = parsed?.entry;
    if (!e || typeof e.id !== "string" || typeof e.text !== "string" || typeof e.at !== "number") continue;
    records += 1;
    byId.set(e.id, e as Outbound);
  }
  journalState.records = records;
  return [...byId.values()].sort((a, b) => a.at - b.at);
}

/**
 * Rewrite the journal from the live array once it outgrows its budget. Called after an append, so the file is
 * bounded by the outbox cap rather than by how long the pod has been up.
 */
function journalCompact(outbox: Outbound[]): void {
  let size = 0;
  try {
    size = statSync(OUTBOX_FILE).size;
  } catch {
    return;
  }
  if (size < OUTBOX_JOURNAL_MAX_BYTES) return;
  const now = Date.now();
  const keep = outbox.filter((o) => now - o.at <= OUTBOX_JOURNAL_MAX_AGE_MS);
  try {
    writeFileSync(OUTBOX_FILE, keep.map((o) => JSON.stringify({ recordedAt: now, entry: o }) + "\n").join(""));
    journalState.records = keep.length;
    journalState.error = "";
  } catch (e: any) {
    journalState.error = String(e?.message || e);
  }
}

const OUTBOUND_CAP = 50;
const OUTBOUND_CLAIM_MS = 30_000;
const OUTBOUND_ATTEMPTS = 5;
const OUTBOUND_MAX_CHARS = 4000;

/**
 * Publish-policy knobs. Every default is the strict setting the 2026-11-30 audit asked for; loosening one is
 * a deliberate act, and the gate logs which rule produced each decision so a change is measurable.
 */
// "hold" is accepted as the strict mode: the figure rule stops being a hold with the outbox's autonomy, so
// the env knob's old name is kept as a harmless alias and the real name is "strict".
const PEER_FIGURE_MODE: "strict" | "figures-only" | "off" =
  process.env.PI_CHAT_PEER_FIGURES === "figures-only" || process.env.PI_CHAT_PEER_FIGURES === "off"
    ? (process.env.PI_CHAT_PEER_FIGURES as "figures-only" | "off")
    : "strict";
const CORRECTION_MODE: "thread" | "legacy" = process.env.PI_CHAT_CORRECTIONS === "legacy" ? "legacy" : "thread";
/** An identical body inside this window collapses into the earlier post. 5 minutes, per the audit. */
const DEDUPE_MS = Number(process.env.PI_CHAT_DEDUPE_MS ?? 300_000);
/**
 * How many times one run may be refused for correction wording that names no target before the gate stops
 * arguing. Counted per turn, not per session: the rule exists to make the model pass `corrects:`, and a
 * session-wide cap would switch it off for the rest of the day after two posts - which is how an optional
 * `corrects:` stayed unused in the first place. 0 turns the refusal off.
 */
const CORRECTION_REFUSAL_CAP = Number(process.env.PI_CHAT_CORRECTION_REFUSALS ?? 2);
/** How much tool output per turn is scanned for corroborating numbers. */
const FIGURE_SCAN_CHARS = Number(process.env.PI_CHAT_FIGURE_CHARS ?? 150_000);
/** How many in-flight tool calls keep their arguments around for the corroboration check. */
const TOOL_ARGS_CAP = 200;

/**
 * A message Pi asked to post into Chat with nothing prompting it - a schedule firing, an auto-resume
 * after a pod restart, a peer hand-off. It lives here, in the session's own memory, rather than on a
 * second authenticated surface on the bridge: the bridge holds the Chat credential and is already the
 * only writer, so it drains this list on a short timer. The bridge refuses anything whose space is not
 * in PI_CHAT_OUTBOUND_SPACES, which is the real gate.
 */
interface Outbound {
  id: string;
  space: string;
  thread?: string;
  text: string;
  reason?: string;
  at: number;
  attempts: number;
  status: "queued" | "delivered" | "failed" | "dry-run";
  error?: string;
  messageName?: string;
  claimedAt?: number;
  /** Where the run that posted this actually came from, and what it claimed. */
  origin?: Origin;
  /**
   * What the *gate* treated it as. Equal to `origin` except on a mixed run, where a person opened the run and
   * a wake rode it: the post is gated as machine work.
   */
  gateOrigin?: Origin;
  reasonClaimed?: string;
  reasonNote?: string;
  /** Outbox id or Chat message name of the post a correction corrects. */
  corrects?: string;
  /** What the figure rule found: figures this turn corroborated and figures it did not. */
  figures?: { matched: string[]; unverified: string[]; noFigures: boolean };
  /** The figure rule's own sentence, so a reader can see what was not measured. */
  figureNote?: string;
  decidedAt?: number;
  /** How many identical sends this entry swallowed inside the dedupe window. */
  suppressedDuplicates?: number;
  /** Set on an entry that came back from the journal rather than being queued in this process. */
  restoredAt?: number;
}

/** Per-message reminder of the bridge's forwarding rule, appended after the user's text. */
const CHAT_RULE = "[chat bridge: only your final text block is posted back to Chat - intermediates are dropped. End with a self-contained answer.]";

function makeTurn(id: string, input: TurnInput): Turn {
  return { id, status: "running", inputs: [input], tools: [], streaming: "", parts: [], last: "", turns: 0, createdAt: Date.now() };
}

export default function activate(pi: ExtensionAPI) {
  refreshEndpoint();
  if (FORCE_OFF || !TOKEN) return;

  const turns = new Map<string, Turn>();
  const order: string[] = [];
  // Chat messages that arrived while a run was going. Pi has no per-message turn to hand us when a
  // follow-up is delivered mid-run - it folds it into the loop that is already streaming - so the queue
  // lives here and is drained only when the session is genuinely idle. That is what gives each Chat
  // message its own answer instead of one combined reply.
  const pending: Turn[] = [];
  let active: Turn | undefined;
  let ctxRef: ExtensionContext | undefined;
  /**
   * True while a compaction - Pi's own threshold path or the idle scheduler - is rewriting the context.
   *
   * Pi refuses a prompt outright during that window: `prompt()` throws "Cannot submit a prompt while
   * compaction is in progress", and no extension event runs before the check, so nothing can intercept
   * it. For the person in the pane that is invisible (the message goes in the queue a moment later); for
   * a Chat message it used to mean the bridge answered the human with "Couldn't reach Pi". Measured cost
   * of one compaction here: 55 s (this fleet: 70 s median, 226 s p90), which is longer than anybody
   * waiting for a reply should have to sit through with an error.
   *
   * So a prompt that arrives mid-compaction is held in `pending` here, and sent when the context is
   * rewritten. The alternative - let Pi refuse and let the bridge apologise - loses the message.
   */
  let compacting = false;
  let compactSince = 0;
  let compactTimer: ReturnType<typeof setInterval> | undefined;
  /** A missed end event must not wedge the chat path, so the flag is allowed to expire on a timer. */
  const COMPACT_WEDGE_MS = 5 * 60_000;
  let server: ReturnType<typeof createServer> | undefined;
  let paneRuns = 0;

  // ---------------------------------------------------------------- turn bookkeeping

  function note(turn: Turn) {
    if (!order.includes(turn.id)) order.push(turn.id);
    turns.set(turn.id, turn);
    while (order.length > TURN_CAP) {
      const dead = order.shift();
      if (dead) turns.delete(dead);
    }
  }

  // pump sends the oldest queued Chat message, but only into an idle session. Until then the turn stays
  // "queued" and the bridge simply keeps waiting, which is the honest state.
  function pump() {
    if (!pending.length || active || compacting) return;
    const ctx = ctxRef;
    if (!ctx || !ctx.isIdle()) return;
    const turn = pending.shift()!;
    turn.status = "running";
    turn.startedAt = Date.now();
    active = turn;
    // The extension-facing sendUserMessage is fire-and-forget: a compaction refusal is swallowed into an
    // internal error listener, not thrown at us. It can still throw synchronously when the runtime is
    // being torn down, which is real and is handled below. The honest compaction handling is the
    // `compacting` flag and the events around it - a queued turn is only ever sent when the flag says
    // the session is rewritable, and leaveCompaction re-pumps when the end event arrives.
    try {
      pi.sendUserMessage(turn.content || []);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Synchronous tear-down: the send never started, so put the turn back rather than recording a
      // run that never happened. The compacting flag is already true (pump would have returned), so this
      // is the honest failure mode, not a refusal.
      active = undefined;
      pending.unshift(turn);
      turn.status = "queued";
      turn.startedAt = undefined;
      note(turn);
      log(`turn ${turn.id} returned to the queue: ${message}`);
      return;
    }
    note(turn);
    // The queue is empty now, so the hint that made idle-compaction decline no longer describes anything.
    if (!pending.length) releaseHumanPending();
  }

  /**
   * The write half of idle-compaction's human-pending gate (pi-ed, 2026-12-10). While a person's Chat message
   * waits here, a compaction started on this pod would make them wait behind something they did not ask for,
   * so the file says "a human is pending" and idle-compaction declines while it exists.
   *
   * It is a hint, never a lock: the write is best-effort, the file is refreshed on every hold so a live queue
   * never looks stale, and pi-ed bounds the decline by age (15 min) - a pod that dies leaves an old file behind
   * and the scheduler still compacts. Env is the seam the tests use; the default is the shared gate directory.
   *
   * One file per writer, because the read side is a prefix filter over the directory: a single shared file has
   * many writers and one remover, so whichever bridge drained first would unlink the flag while another still
   * held a person's turn (pi-ed, 2026-12-10). The basename carries this writer's session name so the skip row
   * names the holder rather than just the fact, and the `human-pending` prefix is the whole contract.
   */
  const humanPendingDir = () => process.env.PI_CHAT_HUMAN_PENDING_DIR || "/workspace/.pi/idle-compaction";
  const humanPendingFile = () => {
    const override = process.env.PI_CHAT_HUMAN_PENDING_FILE;
    if (override) return override;
    // Unique per writer, which is the entire point of the split: `getSessionName()` is undefined until a session
    // is titled, so a name alone can collide between two gateways that were never named - and the collision is
    // the old bug, two writers with one remover. The pod name is always there, so it is always in the basename.
    const clean = (value: string) => value.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "");
    const who = [clean(pi.getSessionName?.() || ""), clean(hostname()).slice(0, 63)].filter(Boolean).join("-");
    return join(humanPendingDir(), `human-pending.${who || "gateway"}`);
  };

  function holdHumanPending(what: string) {
    try {
      mkdirSync(dirname(humanPendingFile()), { recursive: true });
      writeFileSync(humanPendingFile(), `${process.pid} ${new Date().toISOString()} ${what}\n`);
    } catch {
      // A gateway that cannot write a hint still owes the person their message: the queue is the guarantee.
    }
  }

  function releaseHumanPending() {
    try {
      if (existsSync(humanPendingFile())) unlinkSync(humanPendingFile());
    } catch {
      // Same reasoning: leaving the file is the bounded-degrade direction, removing it is best-effort.
    }
  }

  /**
   * The session runtime rejects every prompt while a compaction owns the session, and the extension-facing
   * `pi.sendUserMessage` swallows that rejection into an internal error listener rather than throwing it at
   * us. So nothing in this file can observe the refusal; the only honest handling is to not send at all -
   * the `compacting` flag (set by `session_before_compact` and the watchdog) is what keeps a prompt out
   * of the send call, and the end events are what pump the queue again.
   */

  function holdForCompactionEnd() {
    if (!compacting) {
      compacting = true;
      compactSince = Date.now();
    }
    if (compactTimer) return;
    // Poll rather than trusting the events alone: an aborted compaction (the idle scheduler's deadline
    // calls ctx.abort()) has been seen to leave no clean end event, and a queued Chat message with no
    // route to a retry is a lost message.
    compactTimer = setInterval(() => {
      if (compacting && Date.now() - compactSince > COMPACT_WEDGE_MS) {
        ctxRef?.ui.notify("pi-chat-gateway: gave up waiting on a compaction that never reported back; resuming", "warning");
        leaveCompaction("watchdog");
      }
      if (!compacting) return;
      pump();
      if (!pending.length && !active) leaveCompaction("drained");
    }, 1000);
  }

  function leaveCompaction(reason: string) {
    compacting = false;
    if (compactTimer) {
      clearInterval(compactTimer);
      compactTimer = undefined;
    }
    if (reason === "watchdog") ctxRef?.ui.notify("pi-chat-gateway: compaction wait released", "info");
    pump();
  }

  // ---------------------------------------------------------------- outbound (agent-initiated posts)

  const outbox: Outbound[] = [];
  /**
   * Restore the journal before anything can post. The dedupe window and the handles
   * `corrects:` resolves against all read this array, so an empty one after a reload is what turns a restart
   * into amnesia: the duplicate check forgets, and the agent is told to name an id that no
   * longer exists. It is a function called after `log` exists rather than inline, because it talks, and
   * `VERBOSE` is not initialised until a few lines below where this is defined.
   *
   * One thing is deliberately not carried across: a post the bridge had claimed but never acked. That state is
   * indistinguishable from "sent, and the ack died with the process", and a second notification on someone's
   * phone is worse than a retry that never happened. So it comes back `failed`, saying why.
   */
  function restoreOutbox(): void {
    const now = Date.now();
    for (const o of journalLoad().slice(-OUTBOUND_CAP)) {
      // A pre-removal journal record still says "held": the hold is gone, so it is restored as queued -
      // the record is the post's own authorization to send.
      if ((o as { status: string }).status === "held") {
        o.status = "queued";
        o.restoredAt = now;
        outbox.push(o);
        continue;
      }
      o.restoredAt = now;
      if (o.status === "queued" && (o.attempts || 0) > 0) {
        o.status = "failed";
        o.error = "not re-sent after a gateway restart: the bridge had claimed it without acking, which cannot be told apart from a delivery whose ack died with the process";
      }
      outbox.push(o);
    }
    journalState.restored = outbox.filter((o) => o.restoredAt).length;
    if (journalState.restored) log(`outbox journal: ${journalState.records} record(s) at ${OUTBOX_FILE}, ${journalState.restored} post(s) restored`);
    if (journalState.error) log(`outbox journal unreadable (${journalState.error}); posting continues without durability`);
  }
  /**
   * The gate's own trail. Off by default because the outbox record is the durable one - every post carries
   * its resolved reason, its measured origin and the figure rule's verdict - and this exists for the pod where
   * somebody is trying to find out why a post did not arrive. PI_CHAT_GATEWAY_LOG=1 turns it on.
   */
  const VERBOSE = process.env.PI_CHAT_GATEWAY_LOG === "1";
  function log(message: string): void {
    if (VERBOSE) process.stderr.write(`pi-chat-gateway ${new Date().toISOString()} ${message}\n`);
  }

  restoreOutbox();

  /**
   * Numbers each turn actually measured, kept off the Turn record so GET /v1/turns stays small. This is what
   * `chat_post` checks a peer-origin figure against, and it deliberately excludes counts taken from a
   * transcript, a source map or a doc - see `corroborates` in gateway/publish-policy.ts.
   */
  const turnFigures = new Map<string, Set<string>>();
  /** Tool-call arguments by call id, kept only long enough to judge the result they produced. */
  const toolArgs = new Map<string, string>();
  const FIGURE_CAP = 4000;

  /** queueOutbound takes a post from the tool or the HTTP surface and queues it for the bridge to send. */
  /** What the publish gate hands queueOutbound. */
  interface QueueInput {
    space?: string;
    thread?: string;
    text?: string;
    reason?: string;
    dryRun?: boolean;
    origin?: Origin;
    reasonClaimed?: string;
    reasonNote?: string;
    corrects?: string;
    /** The figure rule's verdict for this post, so the record says what was not measured. */
    figures?: { matched: string[]; unverified: string[]; noFigures: boolean };
    figureNote?: string;
    /** What the gate treated the run as, which differs from `origin` only on a mixed run. */
    gateOrigin?: Origin;
  }

  function queueOutbound(input: QueueInput): { ok: true; entry: Outbound; duplicateOf?: string } | { ok: false; error: string } {
    const text = typeof input.text === "string" ? input.text.trim() : "";
    if (!text) return { ok: false, error: "text is required" };
    if (text.length > OUTBOUND_MAX_CHARS) return { ok: false, error: `text is ${text.length} characters, over the ${OUTBOUND_MAX_CHARS} limit` };
    const dryRun = !!input.dryRun;
    const space = typeof input.space === "string" ? input.space.trim() : "";
    if (!dryRun && !space) return { ok: false, error: "space is required unless dry-run" };
    if (space && !SPACE_NAME.test(space)) return { ok: false, error: `space must look like "spaces/…" (got ${JSON.stringify(space)})` };
    const thread = typeof input.thread === "string" ? input.thread.trim() : "";
    if (thread && !SPACE_NAME.test(thread)) return { ok: false, error: `thread must look like "spaces/…/threads/…" (got ${JSON.stringify(thread)})` };
    const now = Date.now();
    const entry: Outbound = {
      id: randomUUID().slice(0, 16),
      space,
      text,
      reason: typeof input.reason === "string" ? input.reason.slice(0, 60) : undefined,
      at: now,
      attempts: 0,
      status: dryRun ? "dry-run" : "queued",
      origin: input.origin,
      gateOrigin: input.gateOrigin,
      reasonClaimed: input.reasonClaimed,
      reasonNote: input.reasonNote,
      corrects: input.corrects,
      figures: input.figures,
      figureNote: input.figureNote,
      decidedAt: dryRun ? undefined : now,
    };
    if (thread) entry.thread = thread;
    if (dryRun) return { ok: true, entry };
    const dupe = duplicateOf(outbox, { space, text, at: entry.at }, now, DEDUPE_MS);
    if (dupe) {
      dupe.suppressedDuplicates = (dupe.suppressedDuplicates || 0) + 1;
      dupe.decidedAt = now;
      journalAppend([dupe]);
      journalCompact(outbox);
      log(`${dupe.id} duplicate suppressed (#${dupe.suppressedDuplicates}): ${text.replace(/\s+/g, " ").slice(0, 60)}`);
      return { ok: true, entry: dupe, duplicateOf: dupe.id };
    }
    outbox.push(entry);
    while (outbox.length > OUTBOUND_CAP) outbox.shift();
    journalAppend([entry]);
    journalCompact(outbox);
    log(`${entry.id} queued outbound ${entry.space}${entry.thread ? " in-thread" : ""} "${entry.text.replace(/\s+/g, " ").slice(0, 60)}"${entry.reason ? ` [${entry.reason}]` : ""}${entry.figures?.unverified.length ? ` [unverified: ${entry.figures.unverified.join(",")}]` : ""}`);
    return { ok: true, entry };
  }

  /** takeOutbox hands the bridge everything due: queued, or claimed long enough ago that the claim lapsed. */
  function takeOutbox(): Outbound[] {
    const now = Date.now();
    const due = outbox.filter((o) => o.status === "queued" && (!o.claimedAt || now - o.claimedAt > OUTBOUND_CLAIM_MS));
    for (const o of due) {
      o.claimedAt = now;
      o.attempts += 1;
    }
    journalAppend(due);
    journalCompact(outbox);
    return due;
  }

  function ackOutbound(id: string, ok: boolean, messageName?: string, error?: string, permanent?: boolean): Outbound | undefined {
    const entry = outbox.find((o) => o.id === id);
    if (!entry) return undefined;
    if (ok) {
      entry.status = "delivered";
      entry.messageName = messageName;
      entry.error = undefined;
    } else if (permanent || entry.attempts >= OUTBOUND_ATTEMPTS) {
      // The bridge calls a post into a space nobody granted permanent: retrying it five times would
      // produce five log lines and the same refusal, and would tell the agent nothing new.
      entry.status = "failed";
      entry.error = error;
    } else {
      // Back to queued with no claim, so the next drain retries it. Permanent refusals are avoided by
      // the bridge acking them as a failure it means; it says so in `error` and the tool result carries it.
      entry.status = "queued";
      entry.claimedAt = undefined;
      entry.error = error;
    }
    journalAppend([entry]);
    journalCompact(outbox);
    return entry;
  }

  /**
   * Where a post goes when the caller did not say: the space of the most recent Chat message this session
   * has seen, at its root. That is Ed's rule - "when setting a schedule, we need to convey the chat or
   * thread to respond in (assume root of this chat if unset)" - and the same default serves an auto-resume
   * or a peer wake, because in all three cases "this chat" is the conversation already in progress.
   */
  function latestChatSpace(): { space?: string } {
    for (let i = order.length - 1; i >= 0; i--) {
      const input = turns.get(order[i])?.inputs[0];
      if (input?.source === "chat" && input.space && SPACE_NAME.test(input.space)) return { space: input.space };
    }
    return {};
  }

  function textOf(message: any): string {
    const content = message?.content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
      .filter((part: any) => part?.type === "text" && typeof part.text === "string")
      .map((part: any) => part.text)
      .join("");
  }

  // Some models emit tool-call scaffolding as ordinary text instead of issuing a real tool call.
  // Seen live on 2026-11-20: the Chat thread received "<tool_call> <function=...> ..."
  // verbatim because that markup was the final assistant message of the run. It is never an
  // answer, so it must not be handed to the bridge as one.
  const CONTROL_MARKUP =
    /<\s*(\/\s*)?(tool_call|tool_use|function_calls|function|parameter|parameter_name|parameter_value|antml:\w+)\b[^>]*\/?>|<\s*\|\s*tool_call\s*\|\s*>|<\s*function=|\b\|\|\|tool_call\|\|\|/i;

  function looksLikeControlMarkup(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) return false;
    if (!CONTROL_MARKUP.test(trimmed)) return false;
    // A genuine answer may quote tool syntax on purpose ("call `reload_pi`, it looks like this"),
    // so only treat the block as scaffolding when the markup dominates it.
    const stripped = trimmed.replace(CONTROL_MARKUP.global ? new RegExp(CONTROL_MARKUP.source, "gi") : CONTROL_MARKUP, "");
    const prose = stripped.replace(/[\s<>\/=|"'.,-]+/g, "").length;
    return prose < trimmed.replace(/[\s<>\/=|"'.,-]+/g, "").length * 0.5;
  }

  function idsOf(text: string): string[] {
    const found: string[] = [];
    for (const match of text.matchAll(MARKER)) found.push(match[1]);
    return found;
  }

  function currentModel(): string | undefined {
    const model = ctxRef?.model as any;
    if (!model) return undefined;
    return model.id ? `${model.provider ?? "model"}/${model.id}` : String(model);
  }

  // A run a human started by typing in the pane is not a Chat turn, and must not have its output
  // mailed into a thread. It gets recorded as a "pane" turn so /v1/state can still explain it.
  function openPaneTurn(): Turn {
    const turn = makeTurn(`pane-${++paneRuns}`, { id: `pane-${paneRuns}`, text: "", source: "pane", at: Date.now() });
    // A pane run is the person at the terminal unless a message_start overwrites it. chat_post can still
    // block a post from it: being at a keyboard is not the same as having asked for a Chat notification.
    turn.origin = "pane";
    // Until a user message arrives we do not know whether anybody is in this run at all - Pi fires agent_start
    // first, so a wake that *starts* a run lands here and must own its origin.
    turn.placeholder = true;
    note(turn);
    return turn;
  }

  // ---------------------------------------------------------------- event wiring

  const off: Array<() => void> = [];

  // agent_settled covers the common case; the tick covers a settled event we missed (a run started from
  // the pane, a restart, an abort that did not report) so a queued message is never stranded.
  const pumpTimer = setInterval(pump, 1000);
  off.push(() => clearInterval(pumpTimer));

  off.push(
    pi.on("session_start", async (_event, ctx) => {
      ctxRef = ctx;
      // Re-entrant start (session switch, /reload): keep exactly one listener.
      if (server) return;
      server = createServer(handle);
      server.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "EADDRINUSE") ctx.ui.notify(`pi-chat-gateway: port ${PORT} already in use`, "error");
      });
      server.listen(PORT, BIND, () => {
        ctx.ui.notify(`pi-chat-gateway listening on ${BIND}:${PORT}`, "info");
      });
    }),
  );

  off.push(
    pi.on("session_shutdown", async () => {
      releaseHumanPending();
      // The event handlers Pi gave us back are cheap to drop, and the timers attached to them are not:
      // an uncleared 1 s interval keeps the process of a `pi --print` run alive after the session ends,
      // which is exactly what a test that boots the extension discovers the hard way.
      for (const f of off.splice(0)) {
        try {
          f();
        } catch {
          // best effort
        }
      }
      if (compactTimer) {
        clearInterval(compactTimer);
        compactTimer = undefined;
      }
      const closing = server;
      server = undefined;
      if (!closing) return;
      try {
        closing.closeAllConnections?.();
      } catch {
        // best effort
      }
      closing.close();
    }),
  );

  // A compaction owns the session: Pi refuses prompts while it runs, so the queue waits here instead of
  // being thrown at a shut door. These events cover both paths - Pi's own threshold compaction and the
  // idle scheduler's - and `session_compact_failed` matters most: it means Pi gave up, so a held Chat
  // message should be sent now rather than apologise.
  off.push(
    pi.on("session_before_compact", async (_event, ctx) => {
      ctxRef = ctx;
      holdForCompactionEnd();
    }),
  );

  off.push(
    pi.on("session_compact", async (_event, ctx) => {
      ctxRef = ctx;
      leaveCompaction("session_compact");
    }),
  );

  off.push(
    pi.on("session_compact_failed", async (_event, ctx) => {
      ctxRef = ctx;
      leaveCompaction("session_compact_failed");
    }),
  );

  // Every handler refreshes ctxRef rather than trusting the one it was handed: the session object
  // changes on /new and on session switch, and a stale ctx.abort() would abort nothing.
  off.push(
    pi.on("agent_start", async (_event, ctx) => {
      ctxRef = ctx;
      // Pi fires agent_settled at the end of every run, which clears `active`. If a turn is still held here but
      // has already ended, the settle event was missed - and a wake that starts a new run must own its origin
      // rather than landing on a finished person turn and turning that turn mixed. An injection that arrives
      // *inside* a run does not fire agent_start, which is what keeps the mixed case intact.
      if (active && (active.endedAt || active.settledAt || active.status === "settled" || active.status === "aborted" || active.status === "error")) {
        log(`turn ${active.id} (${active.status}) closed by a new agent_start`);
        active = undefined;
      }
      if (!active) active = openPaneTurn();
      active.startedAt ||= Date.now();
      active.model = currentModel();
    }),
  );

  off.push(
    pi.on("message_start", async (event, ctx) => {
      ctxRef = ctx;
      const message: any = event.message;
      // Machine-origin turns come first, and on `customType` rather than on role: Pi injects peer wakes,
      // ambient pulses, scheduled prompts and resume prompts as custom messages (316 pulses, 193 wakes,
      // 19 schedule-runs and 10 resume prompts in this session's own transcript), and those are the runs that
      // used to speak to Ed unasked - 16 posts from a wake and 8 from a pulse, against 1 from a human.
      const customType = typeof message?.customType === "string" ? message.customType : "";
      // v0.3.0 of pi-team-room puts the origin of its own injection in `turnOrigin`; older builds leave it
      // absent and we classify from `customType` instead.
      const turnOrigin = typeof message?.turnOrigin === "string" ? message.turnOrigin : typeof message?.details?.turnOrigin === "string" ? message.details.turnOrigin : "";
      if (customType || turnOrigin) {
        // Some injections are informational: pi-team-room restates the current checkpoint into every run it
        // attends, and stamps that entry with the origin it *guessed* for the run (`turnOrigin: "pulse"`). It
        // is not a wake, and letting it re-decide the origin dropped a person's DM answer in silence -
        // measured 2026-12-01T09:38:41Z, turn c8c833544ce0cf20, 697 characters, dm=true, personAsked=true.
        if (isOriginNeutral(customType)) {
          log(`turn ${active?.id ?? "-"} ignored ${customType} for origin (origin stays ${active?.origin ?? "unset"})`);
          return;
        }
        const origin = classifyOrigin({ customType, turnOrigin, text: textOf(message) });
        if (!active) active = openPaneTurn();
        // A run that already carries a person's message is now also serving a machine wake: the final block can
        // belong to either, and posting the wrong one is what put internal prose in front of a room. The origin
        // stays what *started* the run - a person's message is the stronger claim, and demoting it is what
        // silenced the DM above. `mixed` is the second signal the bridge reads, not a rewrite.
        if (!active.placeholder && (isPersonOrigin(active.origin || "unknown") || active.inputs.some((input) => input.source === "chat"))) {
          active.mixed = true;
          active.customType = customType;
          log(`turn ${active.id} mixed=true (origin stays ${active.origin}; a ${origin} injection rode the same run)`);
          return;
        }
        active.origin = origin;
        active.customType = customType;
        log(`turn ${active.id} origin=${origin} (customType ${customType || "-"} turnOrigin ${turnOrigin || "-"})`);
        return;
      }
      if (message?.role !== "user") return;
      // From here the run has a person's message in it, whatever `agent_start` had opened as a placeholder.
      if (active) active.placeholder = false;
      const raw = textOf(message);
      const refs = [...raw.matchAll(TURN_TOKEN)].map((m) => m[1].toLowerCase());
      const ids = idsOf(raw);
      if (ids.length === 0) return;
      // The marker tells us which Chat message this prompt is. The POST /v1/prompt handler has
      // already claimed it in both paths (new turn while idle, folded steer while busy), so the
      // usual outcome here is a no-op. The fall-through covers a human typing a marked prompt into
      // the pane by hand: claim it, because its answer is still something somebody is waiting for.
      if (ids.some((id) => turns.has(id))) return;
      const queuedTurn = turns.get(ids[0]);
      if (queuedTurn && queuedTurn !== active) {
        // A follow-up queued at POST time is now running as its own agent run. Adopt the turn we made
        // for it instead of opening a duplicate, so its answer stays attributed to the Chat message that
        // asked for it - that attribution is what keeps two prompts from being answered as one.
        queuedTurn.status = "running";
        queuedTurn.startedAt ||= Date.now();
        active = queuedTurn;
        for (const id of ids) {
          turns.set(id, queuedTurn);
          if (!order.includes(id)) order.push(id);
        }
        note(queuedTurn);
        return;
      }
      const input: TurnInput = { id: ids[0], text: cleanTurnTokens(raw.replace(MARKER, "")).trim(), source: "chat", at: Date.now() };
      const target = active && !ctx.isIdle() ? active : undefined;
      if (target) {
        target.inputs.push(input);
        note(target);
      } else {
        const turn = makeTurn(input.id, input);
        turn.startedAt = Date.now();
        note(turn);
        active = turn;
      }
      const owner = active!;
      // A human turn sets the reason a post may claim. Posts are no longer held for it to release: the
      // outbox sends autonomously, so nothing waits here.
      if (owner.origin && owner.origin !== "human") owner.mixed = true;
      owner.origin = "human";
      if (refs.length) {
        owner.refs = Array.from(new Set([...(owner.refs ?? []), ...refs]));
      }
      for (const id of ids) {
        turns.set(id, owner);
        if (!order.includes(id)) order.push(id);
      }
    }),
  );

  off.push(
    pi.on("message_update", async (event, ctx) => {
      ctxRef = ctx;
      if (!active || event.message?.role !== "assistant") return;
      active.streaming = textOf(event.message);
    }),
  );

  off.push(
    pi.on("message_end", async (event, ctx) => {
      ctxRef = ctx;
      if (!active || event.message?.role !== "assistant") return;
      const text = textOf(event.message).trim();
      active.streaming = "";
      if (!text) return;
      active.parts.push(text);
      // `last` stays the raw final message (the pane and GET /v1/turns/:id should see what the
      // model actually produced); `answer` is what the bridge is allowed to post.
      active.last = text;
      if (!looksLikeControlMarkup(text)) active.answer = text;
      else active.answerRejected = text;
    }),
  );

  off.push(
    pi.on("turn_end", async (event, ctx) => {
      ctxRef = ctx;
      if (!active) return;
      active.turns = event.turnIndex + 1;
    }),
  );

  off.push(
    pi.on("tool_execution_start", async (event, ctx) => {
      ctxRef = ctx;
      if (!active) return;
      pushTool(active, { id: event.toolCallId, name: event.toolName, phase: "start", summary: summarise(event.args), at: Date.now() });
      // What the call *asked for* is where a bogus measurement is visible. Counting strings in a session
      // transcript looks like evidence and is not, so the args are remembered to judge the result by.
      const argsText = safeJson(event.args);
      toolArgs.set(event.toolCallId, argsText.slice(0, 2000));
      while (toolArgs.size > TOOL_ARGS_CAP) {
        const oldest = toolArgs.keys().next();
        if (oldest.done) break;
        toolArgs.delete(oldest.value);
      }
    }),
  );

  off.push(
    pi.on("tool_execution_end", async (event, ctx) => {
      ctxRef = ctx;
      if (!active) return;
      const args = toolArgs.get(event.toolCallId) || "";
      toolArgs.delete(event.toolCallId);
      const resultText = fullText(event.result);
      const figures = active ? turnFigures.get(active.id) || newTurnFigures(active.id) : undefined;
      // A corroborating call's own arguments count too: `--since=24h` is part of the measurement, and a post
      // that says "in 24h" is stating the window it queried, not inventing a figure.
      if (figures && !event.isError && corroborates(args)) {
        for (const n of (args + " " + resultText).match(/\d[\d,]*(?:\.\d+)?/g) || []) {
          const norm = n.replace(/,/g, "");
          if (norm && !figures.has(norm)) figures.add(norm);
          if (figures.size >= FIGURE_CAP) break;
        }
      }
      pushTool(active, {
        id: event.toolCallId,
        name: event.toolName,
        phase: "end",
        summary: summarise(event.result),
        isError: event.isError,
        at: Date.now(),
      });
    }),
  );

  off.push(
    pi.on("agent_end", async (_event, ctx) => {
      ctxRef = ctx;
      // First end only: the bridge has already posted whatever this run's last message said, and a
      // later change is handled as a correction, not a second timestamp.
      if (!active || active.endedAt) return;
      active.endedAt = Date.now();
      pump();
    }),
  );

  off.push(
    pi.on("agent_settled", async (event, ctx) => {
      ctxRef = ctx;
      const turn = active;
      active = undefined;
      if (!turn) return;
      turn.settledAt = Date.now();
      // An aborted run still settles; the distinction matters because the bridge should say
      // "stopped" rather than present a half answer as an answer.
      turn.status = event.aborted ? "aborted" : "settled";
      note(turn);
      pump();
    }),
  );

  off.push(
    pi.on("model_select", async (_event, ctx) => {
      ctxRef = ctx;
      if (active) active.model = currentModel();
    }),
  );

  function pushTool(turn: Turn, step: ToolStep) {
    turn.tools.push(step);
    if (turn.tools.length > TOOL_TRAIL_CAP) turn.tools.splice(0, turn.tools.length - TOOL_TRAIL_CAP);
  }

  function safeJson(value: any): string {
    try {
      return typeof value === "string" ? value : JSON.stringify(value) || "";
    } catch {
      return String(value);
    }
  }

  /** Like `summarise` but uncapped up to FIGURE_SCAN_CHARS: a number past the 240-char summary still counts. */
  function fullText(value: any): string {
    let text: string;
    if (typeof value === "string") text = value;
    else if (value && Array.isArray(value.content)) {
      text = value.content
        .filter((part: any) => part?.type === "text")
        .map((part: any) => part.text)
        .join(" ");
    } else text = safeJson(value);
    return (text || "").slice(0, FIGURE_SCAN_CHARS);
  }

  function newTurnFigures(turnId: string): Set<string> {
    const set = new Set<string>();
    turnFigures.set(turnId, set);
    while (turnFigures.size > TURN_CAP) {
      const oldest = turnFigures.keys().next();
      if (oldest.done) break;
      turnFigures.delete(oldest.value);
    }
    return set;
  }

  function summarise(value: any): string {
    let text: string;
    if (typeof value === "string") text = value;
    else if (value && Array.isArray(value.content)) {
      text = value.content
        .filter((part: any) => part?.type === "text")
        .map((part: any) => part.text)
        .join(" ");
      if (!text && typeof value.isError === "boolean") text = JSON.stringify(value.details ?? {}).slice(0, 120);
    } else {
      try {
        text = JSON.stringify(value);
      } catch {
        text = String(value);
      }
    }
    text = (text || "").replace(/\s+/g, " ").trim();
    return text.length > SUMMARY_CHARS ? `${text.slice(0, SUMMARY_CHARS)}…` : text;
  }

  // ---------------------------------------------------------------- HTTP

  function authorized(request: IncomingMessage): boolean {
    const value = request.headers.authorization || "";
    // RFC 7235 makes the scheme name case-insensitive. Matching the literal "Bearer " would 401 a client
    // that sent "bearer", and on a gate whose only auth is a token, a 401 reads like a wrong token - which
    // sends whoever is debugging into checking the Secret instead of the header.
    const space = value.indexOf(" ");
    if (space < 0 || value.slice(0, space).toLowerCase() !== "bearer") return false;
    const provided = Buffer.from(value.slice(space + 1));
    const expected = Buffer.from(TOKEN);
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  }

  function sendJson(response: ServerResponse, status: number, value: unknown) {
    const body = JSON.stringify(value);
    response.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
    response.end(body);
  }

  async function readBody(request: IncomingMessage): Promise<any> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY_BYTES) throw new Error("request body too large");
      chunks.push(chunk as Buffer);
    }
    if (!chunks.length) return {};
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }

  function turnView(turn: Turn) {
    const progress = turn.tools.slice(-3).map((step) => `${step.name}${step.phase === "end" && step.isError ? " (error)" : ""}`);
    return {
      id: turn.id,
      status: turn.status,
      source: turn.inputs[0]?.source ?? "pane",
      inputs: turn.inputs.map((input) => ({ id: input.id, user: input.user, space: input.space, replyTo: input.replyTo, at: input.at, text: input.text })),
      createdAt: turn.createdAt,
      startedAt: turn.startedAt,
      endedAt: turn.endedAt,
      refs: turn.refs,
      origin: turn.origin,
      mixed: turn.mixed,
      settledAt: turn.settledAt,
      turns: turn.turns,
      model: turn.model,
      error: turn.error,
      streaming: turn.streaming,
      last: turn.last,
      // What the bridge should post as the answer: the last assistant message that is real prose,
      // falling back to earlier prose in the run (some models answer across several messages).
      // If every assistant block is scaffolding, text is empty and the bridge reports that honestly.
      text: turn.answer || turn.parts.filter((part) => !looksLikeControlMarkup(part)).join("\n\n"),
      answerRejected: turn.answerRejected,
      parts: turn.parts.length,
      progress: progress.join(", "),
      tools: turn.tools,
    };
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const url = request.url || "";
    const method = request.method || "GET";
    if (method === "GET" && (url === "/healthz" || url === "/v1/healthz")) {
      sendJson(response, 200, { ok: true, version: VERSION, enabled: true });
      return;
    }
    if (!authorized(request)) {
      sendJson(response, 401, { error: "unauthorized" });
      return;
    }

    if (method === "GET" && url === "/v1/state") {
      const ctx = ctxRef;
      sendJson(response, 200, {
        ok: true,
        version: VERSION,
        idle: ctx ? ctx.isIdle() : true,
        hasPendingMessages: ctx ? ctx.hasPendingMessages() : false,
        // The bridge reports this when an answer is slow: "waiting on a compaction" is a different wait
        // from "Pi is thinking", and a human reading a stale 👀 deserves to know which.
        compacting,
        sessionId: ctx?.sessionManager.getSessionId(),
        sessionName: pi.getSessionName(),
        cwd: ctx?.cwd,
        model: currentModel(),
        thinkingLevel: ctx?.thinkingLevel,
        activeTurn: active?.id,
        turns: order.length,
        outbox: outbox.filter((o) => o.status === "queued").length,
        // Whether the outbox will still be here after a reload, and how much of it came back. A gateway that
        // cannot write its journal keeps working and quietly loses its posts, which is exactly the state
        // somebody needs to notice without reading this file.
        journal: { file: journalState.file, writable: journalState.ok || journalState.records === 0, records: journalState.records, restored: journalState.restored, error: journalState.error || undefined },
        commands: pi.getCommands().length,
        contextUsage: ctx?.getContextUsage ? safe(() => ctx.getContextUsage()) : undefined,
      });
      return;
    }

    if (method === "GET" && url === "/v1/commands") {
      sendJson(response, 200, { commands: pi.getCommands().map((command: any) => ({ name: command.name, description: command.description, kind: command.kind })) });
      return;
    }

    if (method === "GET" && url === "/v1/turns") {
      sendJson(response, 200, { turns: order.slice(-20).reverse().map((id) => turnView(turns.get(id)!)).filter(Boolean) });
      return;
    }

    if (method === "GET" && url.startsWith("/v1/turns/")) {
      const id = decodeURIComponent(url.slice("/v1/turns/".length));
      const turn = turns.get(id);
      if (!turn) {
        // The bridge distinguishes "gone" (Pi restarted) from "not finished" (still running), so say which.
        sendJson(response, 404, { error: "unknown turn", id });
        return;
      }
      sendJson(response, 200, turnView(turn));
      return;
    }

    if (method === "POST" && url === "/v1/prompt") {
      const body = await readBody(request);
      const text = typeof body.text === "string" ? body.text.trim() : "";
      const images = Array.isArray(body.images) ? body.images : [];
      if (!text && images.length === 0) {
        sendJson(response, 400, { error: "text or images required" });
        return;
      }
      if (images.length > MAX_IMAGES) {
        sendJson(response, 400, { error: `too many images (max ${MAX_IMAGES})` });
        return;
      }
      const id = typeof body.id === "string" && /^[A-Za-z0-9_-]{3,40}$/.test(body.id) ? body.id : randomUUID().slice(0, 8);
      const deliverAs = body.deliverAs === "followUp" ? "followUp" : "steer";
      // The marker is what lets message_start tie this prompt back to a Chat message. Keeping it in
      // the visible text is on purpose: whoever is watching the pane can see which chat id is running.
      // The trailer makes the bridge's forwarding rule self-advertising: only the turn's final
      // assistant text block is posted back to Chat (see turn.last), so the answer must be
      // self-contained. Agents that never read AGENTS.md still learn the invariant at chat time.
      // Kept on its own line so turnView's MARKER stripping leaves user text clean.
      const promptText = `[pi-chat:${id}] ${text || "(image)"}\n${CHAT_RULE}`;
      const content: any[] = [{ type: "text", text: promptText }];
      for (const image of images) {
        if (typeof image?.data !== "string" || typeof image?.mimeType !== "string") {
          sendJson(response, 400, { error: "each image needs data and mimeType" });
          return;
        }
        content.push({ type: "image", data: image.data, mimeType: image.mimeType });
      }

      const turn = makeTurn(id, {
        id,
        text,
        user: typeof body.user === "string" ? body.user : undefined,
        space: typeof body.space === "string" ? body.space : undefined,
        replyTo: typeof body.replyTo === "string" ? body.replyTo : undefined,
        at: Date.now(),
        source: "chat",
      });
      // A prompt that arrived over the bridge IS a person asking, and this is the only place that knows it
      // for certain: `message_start` sees the marker and returns early because this handler has already
      // claimed the id, so an origin set here is the difference between "human" and `undefined` for most real
      // Chat turns. The bridge will not relay a machine-origin run's text into a room, and that rule needs
      // this line to mean anything.
      turn.origin = "human";
      // Ask the session rather than trusting the event flag. `isIdle()` is `!runActive && !compacting`, so
      // one probe covers both windows Pi refuses a send in, and it covers the one the flag cannot: a
      // compaction that owns the session while no run is active. That shape lost Ed's Chat message at
      // 2026-12-10T11:56Z - `busy` was false because there was no run to be busy in, so this fell through to
      // a plain send, and Pi threw "Cannot submit a prompt while compaction is in progress". Nothing here
      // can catch that refusal afterwards: pi.sendUserMessage routes it into runner.emitError (agent-session
      // .js:2910) and ExtensionAPI does not expose runner.onError, so the only honest handling is not to send.
      const sessionIdle = ctxRef ? ctxRef.isIdle() : true;
      const busy = Boolean(active) && !sessionIdle;
      // Only a steer joins the run that is going. A follow-up waits for it, so it keeps its own turn -
      // without that, every Chat message sent while Pi was busy got the same single answer. And no steer
      // or follow-up folds while a compaction owns the session: Pi refuses the send outright (the
      // extension-facing pi.sendUserMessage does not propagate that refusal - it swallows it into an error
      // listener - so a steer sent during one would silently vanish), so every delivery mode becomes a
      // queue. The answer is the same one it would have been a minute later.
      const folding = busy && !compacting && deliverAs === "steer";
      // Pi refuses a prompt whenever the session is not idle, so anything that cannot fold into the run that is
      // going has to wait. `compacting` is what the events reported; `!sessionIdle` is what they missed - an
      // idle compaction with no run attached reports neither, and that is the shape that lost the message.
      const queued = compacting || (!sessionIdle && !folding) || (busy && deliverAs === "followUp");
      turn.content = content;
      note(turn);
      if (folding) {
        // Streaming: Pi needs to be told how to queue it. A steer lands between tool calls, which is
        // the Chat UX people expect ("stop, use the other branch").
        try {
          pi.sendUserMessage(content, { deliverAs });
        } catch (error) {
          // Synchronous tear-down (runtime not active). The refusal is not observable here, but a thrown
          // error is real: the turn was not folded into a run, so it queues rather than looks like it ran.
          turn.status = "queued";
          pending.push(turn);
          holdHumanPending(`steer refused by a tearing-down runtime, turn ${id}`);
          note(turn);
          sendJson(response, 202, { ok: true, turnId: id, folded: false, id, queued: true });
          return;
        }
        if (!active!.inputs.some((existing) => existing.id === id)) active!.inputs.push(turn.inputs[0]);
        turns.set(id, active!);
        if (!order.includes(id)) order.push(id);
      } else if (queued) {
        turn.status = "queued";
        pending.push(turn);
        holdHumanPending(`turn ${id} waiting on ${compacting ? "compaction" : "the run in flight"}`);
        // A queue that exists only because a compaction owns the session says so: it is not a
        // follow-up waiting for the current run, and the caller may want to give the turn a moment.
        if (compacting) {
          sendJson(response, 202, { ok: true, turnId: id, folded: false, id, queued: true, compacting: true });
          return;
        }
      } else {
        try {
          pi.sendUserMessage(content);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          turn.status = "error";
          turn.error = message;
          turn.settledAt = Date.now();
          sendJson(response, 500, { error: turn.error, id });
          return;
        }
        active = turn;
        turn.startedAt = Date.now();
      }
      sendJson(response, 202, { ok: true, turnId: folding ? active!.id : id, folded: folding, id, queued });
      return;
    }

    if (method === "POST" && url === "/v1/abort") {
      const ctx = ctxRef;
      if (!ctx || ctx.isIdle()) {
        sendJson(response, 200, { ok: true, aborted: false, reason: "idle" });
        return;
      }
      ctx.abort();
      if (active) {
        active.status = "aborted";
        active.settledAt = Date.now();
      }
      sendJson(response, 200, { ok: true, aborted: true });
      return;
    }

    if (method === "POST" && url === "/v1/command") {
      const body = await readBody(request);
      const name = typeof body.name === "string" ? body.name.replace(/^\//, "").trim() : "";
      if (!/^[A-Za-z0-9:_-]{1,40}$/.test(name)) {
        sendJson(response, 400, { error: "invalid command name" });
        return;
      }
      const args = typeof body.args === "string" ? body.args.trim() : "";
      const line = args ? `/${name} ${args}` : `/${name}`;
      try {
        // Without expandPromptTemplates, sendUserMessage does not dispatch extension commands.
        pi.sendUserMessage(line, { expandPromptTemplates: true });
      } catch (error) {
        sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
        return;
      }
      sendJson(response, 202, { ok: true, command: line });
      return;
    }

    if (method === "POST" && url === "/v1/outbound") {
      const body = await readBody(request);
      // An HTTP post has no turn of its own to be measured against, so the gate treats it as machine-origin:
      // it has to declare a reason it can support, and a peer one still needs a figure from whatever turn is
      // running. Nothing in the fleet calls this surface today; the strictness is so it cannot become the way
      // around the gate.
      const space = typeof body.space === "string" ? body.space.trim() : "";
      if (!space) {
        sendJson(response, 400, { error: "space is required" });
        return;
      }
      const text = typeof body.text === "string" ? body.text : "";
      const gate = gatePost({
        space,
        thread: typeof body.thread === "string" ? body.thread : undefined,
        text,
        reason: typeof body.reason === "string" ? body.reason : undefined,
        corrects: typeof body.corrects === "string" ? body.corrects : undefined,
      });
      if (!gate.ok) {
        sendJson(response, 400, { error: gate.error, reason: gate.reason, origin: gate.origin });
        return;
      }
      const result = queueOutbound({
        space: gate.space,
        thread: gate.thread,
        text,
        reason: gate.reason,
        origin: gate.origin,
        reasonClaimed: typeof body.reason === "string" ? body.reason : undefined,
        reasonNote: gate.note,
        corrects: gate.corrected,
        figures: gate.figures,
        figureNote: gate.figureNote,
        gateOrigin: gate.gateOrigin,
      });
      if (!result.ok) {
        sendJson(response, 400, { error: result.error });
        return;
      }
      sendJson(response, 202, {
        ok: true,
        id: result.entry.id,
        status: result.entry.status,
        space: result.entry.space,
        reason: gate.reason,
        origin: gate.origin,
        gateOrigin: result.entry.gateOrigin,
        duplicateOf: result.duplicateOf,
        figures: result.entry.figures,
        figureNote: result.entry.figureNote,
      });
      return;
    }

    if (method === "GET" && url === "/v1/outbox") {
      // The bridge is the only claiming reader; the claim is recorded here so a bridge that dies mid-post
      // cannot take the same entry again until the claim lapses.
      sendJson(response, 200, { items: takeOutbox() });
      return;
    }

    // A read-only listing, for operators and the integration harness: it never claims, so it cannot
    // produce a second send for an entry a bridge is about to post.
    if (method === "GET" && url.startsWith("/v1/outbox?") && new URL(url, "http://x").searchParams.get("list") === "1") {
      sendJson(response, 200, { items: outbox.map((o) => ({ id: o.id, status: o.status, space: o.space, text: o.text, at: o.at, attempts: o.attempts, reason: o.reason, origin: o.origin, gateOrigin: o.gateOrigin, figures: o.figures, figureNote: o.figureNote, error: o.error, suppressedDuplicates: o.suppressedDuplicates, restoredAt: o.restoredAt })) });
      return;
    }

    if (method === "POST" && url.startsWith("/v1/outbox/")) {
      const body = await readBody(request);
      const id = decodeURIComponent(url.slice("/v1/outbox/".length).replace(/\/ack$/, ""));
      const entry = ackOutbound(id, body.ok === true, typeof body.messageName === "string" ? body.messageName : undefined, typeof body.error === "string" ? body.error : undefined, body.permanent === true);
      if (!entry) {
        sendJson(response, 404, { error: "unknown outbound id", id });
        return;
      }
      sendJson(response, 200, { ok: true, id: entry.id, status: entry.status, error: entry.error });
      return;
    }

    sendJson(response, 404, { error: "not found", url });
  }

  function safe<T>(fn: () => T): T | undefined {
    try {
      return fn();
    } catch {
      return undefined;
    }
  }

  // A command so the person in the pane can check the door without kubectl exec-ing curl.
  pi.registerCommand("chat-gateway", {
    description: "Show the pi-chat gateway status, recent turns, and last Chat prompt",
    handler: async (_args, ctx) => {
      ctxRef = ctx;
      const recent = order.slice(-5).reverse();
      const lines = recent.map((id) => {
        const turn = turns.get(id)!;
        const input = turn.inputs[0];
        return `${turn.id} ${turn.status}${turn.inputs.length > 1 ? ` (+${turn.inputs.length - 1} steers)` : ""} ${turn.turns} turns: ${cleanPrompt(input?.text || "")}`;
      });
      ctx.ui.notify(
        `pi-chat-gateway ${BIND}:${PORT} · ${ctx.isIdle() ? "idle" : "busy"}${active ? ` · turn ${active.id}` : ""}${lines.length ? `\n${lines.join("\n")}` : ""}`,
        "info",
      );
    },
  });

  pi.registerCommand("chat-abort", {
    description: "Abort the run the Chat bridge is currently waiting on",
    handler: async (_args, ctx) => {
      ctxRef = ctx;
      if (ctx.isIdle()) {
        ctx.ui.notify("pi-chat-gateway: nothing running", "info");
        return;
      }
      ctx.abort();
      ctx.ui.notify("pi-chat-gateway: aborted", "info");
    },
  });

  /** The newest turn we know about, for a post made outside a run Pi handed us a message for. */
  function mostRecentTurn(): Turn | undefined {
    let best: Turn | undefined;
    for (const id of order) {
      const t = turns.get(id);
      if (t && (!best || t.createdAt >= best.createdAt)) best = t;
    }
    return best;
  }

  /** One sentence telling the model what the figure rule found, so an unverified number is never
   *  presented as measured. */
  function figureFlag(gate: { figures?: { matched: string[]; unverified: string[]; noFigures: boolean } }): string {
    const f = gate.figures;
    if (!f) return "";
    if (f.unverified.length) return `Figures not produced by this turn's tool output: ${f.unverified.slice(0, 6).join(", ")}. Do not present them as measured.`;
    if (f.noFigures) return "The post states no number; do not present it as a measurement.";
    return "";
  }

  interface GateResult {
    ok: boolean;
    error?: string;
    reason?: Reason;
    origin?: Origin;
    note?: string;
    space: string;
    thread?: string;
    gateOrigin?: Origin;
    figures?: { matched: string[]; unverified: string[]; noFigures: boolean };
    figureNote?: string;
    corrected?: string;
    duplicateOf?: string;
  }

  /**
   * The publish gate, shared by the `chat_post` tool and POST /v1/outbound so there is one rule.
   *
   * It answers three questions the model was previously allowed to answer about itself:
   *   1. who started this turn - read off the transcript, not off `reason`;
   *   2. if a correction, where does it belong - the thread of the post it corrects, never a new root claim;
   *   3. if nobody asked (a peer wake or an ambient pulse), does this post contain a number this turn
   *      actually measured - if not, the post is still sent, and the record says what was not measured.
   * Dedupe of an identical body inside 5 minutes happens in queueOutbound so both surfaces get it.
   */
  function gatePost(input: { space: string; thread?: string; text: string; reason?: string; corrects?: string }): GateResult {
    const turn = active || mostRecentTurn();
    const origin: Origin = turn?.origin || "unknown";
    // A mixed run carries a wake nobody asked about alongside a person's message, so an *unprompted* post from
    // it cannot claim the human pass: in a room there is no guarantee the block is for the person. The relay
    // rule is separate and space-shaped (a DM relays, a room stays quiet), so this is not "a mixed run never
    // answers anybody". The record keeps the measured origin and says which rule fired.
    const gate = gateOrigin(origin, turn?.mixed);
    const decided = decideReason({ reason: input.reason, origin: gate });
    let space = input.space;
    let thread = (input.thread || "").trim() || undefined;
    let corrected: string | undefined;
    const out: GateResult = { ok: true, reason: decided.reason, origin, gateOrigin: gate, space, thread, note: decided.note };
    if (turn?.mixed && isPersonOrigin(origin)) out.note = `${decided.note || ""} the run also carried a machine wake, so the post is gated as machine-origin`.trim();
    if (decided.reason === "correction") {
      const verdict = resolveCorrection({ space, thread, corrects: input.corrects, outbox, mode: CORRECTION_MODE });
      if (!verdict.ok) return { ok: false, error: verdict.error, reason: decided.reason, origin, space, thread, note: decided.note };
      if (verdict.space) space = verdict.space;
      if (verdict.thread) thread = verdict.thread;
      corrected = verdict.via;
      out.corrected = verdict.via;
    }
    out.space = space;
    out.thread = thread;
    // Refused, not hinted: an optional argument that never gets supplied leaves the correction landing as a
    // second root assertion in front of a phone, which is the whole behaviour this gate exists to remove.
    // `legacy` means the before behaviour, so the refusal has to answer to the same switch as the routing:
    // otherwise the knob documented as "restore the old way" would still be enforcing a new rule.
    if (CORRECTION_MODE === "thread" && correctionNeedsHandle({ origin: gate, reason: decided.reason, text: input.text, thread, corrects: input.corrects })) {
      turn!.correctionRefusals = (turn?.correctionRefusals || 0) + 1;
      if (turn!.correctionRefusals <= CORRECTION_REFUSAL_CAP) {
        return {
          ok: false,
          reason: decided.reason,
          origin,
          space,
          thread,
          note: decided.note,
          error:
            `this reads like a correction of something already said and you did not name what it corrects. Pass \`corrects:\` with the handle the earlier post returned - either the outbox id in its "(id …)" or its Chat message name "spaces/…/messages/…" - or a thread "spaces/…/threads/…", and it lands in that thread instead of opening as a new assertion. The gate stops objecting after ${CORRECTION_REFUSAL_CAP} refusals in one run, so this is not a trap; a correction that is real always knows what it fixes.`,
        };
      }
      out.note = `${decided.note || ""} unthreaded correction wording, allowed through after the refusal cap; it will not thread into what it corrects`.trim();
    }
    if (decided.reason === "peer") {
      const verdict = checkFigures({ text: input.text, toolTexts: turn ? turnFigures.get(turn.id) || [] : [], mode: PEER_FIGURE_MODE });
      out.figures = { matched: verdict.matched, unverified: verdict.unverified, noFigures: verdict.noFigures };
      // The record carries what was not measured, whatever the verdict: the post is sent either way.
      out.figureNote = turn?.mixed && isPersonOrigin(origin)
        ? `${verdict.reason} - and the run also carried a machine wake, so the post is gated as machine-origin`
        : verdict.reason;
      if (!verdict.ok) out.note = `${out.note || ""} ${out.figureNote}`.trim();
    }
    return out;
  }

  /**
   * The tool that lets pi-chat speak first. Nothing about it bypasses the bridge: the post is queued here and
   * the bridge sends it under its own Chat credential, which is where the allowlist, the length cap, the
   * per-hour cap, the turn marker and the idempotent client id all live. So this is not a second path to
   * Chat - it is the same path, entered from the other end.
   *
   * What it refuses to take on trust is the reason. In the pinned baseline window (2026-11-29T20:53Z to
   * 2026-11-30T12:51Z, 36 posts on this session's own transcript) 21 opened with correction wording and none
   * named what they corrected, 33 of the turns were started by a peer wake or an ambient pulse, and every post
   * that volunteered a reason said something the run contradicted. Origin is read from the turn, a
   * machine-origin figure has to come from that turn's tool output, and correction wording with no target is
   * refused - because a routing argument that is never supplied is not a mechanism.
   */
  pi.registerTool({
    name: "chat_post",
    label: "Chat post",
    description:
      "Post a message into Google Chat that is not the answer to a Chat message. The gateway resolves `reason` from the origin of the current turn (human|schedule|peer|correction) and overrides a self-reported one, and a correction is routed into the thread of the post it corrects. The bridge only sends posts whose space is in its PI_CHAT_OUTBOUND_SPACES allowlist, and it refuses the rest.",
    promptSnippet: "Post into a Chat space or thread without a Chat message prompting it",
    promptGuidelines: [
      "Publish-first applies to a question about a live state, not to a number: for a figure, measure it in this turn and quote where it came from, because a Chat notification cannot be unsaid.",
      "reason is human|schedule|peer|correction and the gateway derives it from the turn. A turn started by a peer wake or an ambient pulse cannot claim human.",
      "A correction passes corrects: an outbox id, a Chat message name, or the thread it belongs to; it lands in that thread and never as a new root message.",
      "An identical body inside 5 minutes collapses into the earlier post, including a retry aimed at a different space.",
      "Do not use chat_post to narrate progress or to report what you are about to do; post the thing a person needed to hear, once.",
      "A chat_post result saying 'queued' means it is NOT in Chat yet - if it matters that it landed, say so rather than claiming it posted. A figure the gate could not corroborate is reported on the result, not hidden; do not present it as measured.",
    ],
    parameters: Type.Object({
      text: Type.String({ description: "Markdown text to post. Keep it self-contained: a person reading it cold in a room has no idea you asked this question." }),
      space: Type.Optional(Type.String({ description: `Target space, "spaces/…". Defaults to the chat this session is already in.` })),
      thread: Type.Optional(Type.String({ description: `"spaces/…/threads/…". Omit to post at the space root.` })),
      reason: Type.Optional(Type.String({ description: "Why this is being posted unprompted. The gateway checks it against the turn's origin and overrides it; the truth is what ships." })),
      corrects: Type.Optional(Type.String({ description: "Required with reason: 'correction'. The outbox id, Chat message name, or spaces/…/threads/… of the post being corrected." })),
    }),

    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      ctxRef = ctx;
      const target = (params.space || "").trim() || latestChatSpace().space || "";
      if (!target) {
        return {
          content: [{ type: "text", text: 'chat_post needs a space: none was given and this session has not handled a Chat message yet, so there is no "this chat" to default to. Pass space: "spaces/…".' }],
          details: { ok: false },
        };
      }
      const gate = gatePost({ space: target, thread: params.thread, text: params.text, reason: params.reason, corrects: params.corrects });
      if (!gate.ok) {
        return {
          content: [{ type: "text", text: `chat_post refused by the publish gate: ${gate.error}` }],
          details: { ok: false, reason: gate.reason, origin: gate.origin, error: gate.error },
        };
      }
      if (params["dry-run"]) {
        const asPost: Outbound = {
          id: "dry-run",
          space: gate.space,
          thread: gate.thread,
          text: params.text,
          reason: gate.reason,
          at: Date.now(),
          attempts: 0,
          status: "dry-run",
        };
        const body = bodyFor(asPost);
        if (!body.ok) return { content: [{ type: "text", text: `dry-run failed to resolve its target space: ${body.error}` }], details: { ok: false } };
        return {
          content: [
            {
              type: "text",
              text: [
                `DRY RUN - nothing was queued and nothing was sent. What the bridge WOULD send as you to ${gate.space}${gate.thread ? " in-thread" : " (root)"}:`,
                "",
                body.body.text,
                "",
                `name: ${body.body.name || "(root of the space)"}`,
                `mentions: ${body.mentions ? body.mentions.join(", ") : "none"}`,
                `gate: reason=${gate.reason} origin=${gate.origin} (${gate.note})${gate.corrected ? ` corrects via ${gate.corrected}` : ""}`,
              ].join("\n"),
            }
          ],
          details: { ok: true, dryRun: true, name: body.body.name, mentions: body.mentions, reason: gate.reason, origin: gate.origin, gateOrigin: gate.gateOrigin },
        };
      }
      const queued = queueOutbound({
        space: gate.space,
        thread: gate.thread,
        text: params.text,
        reason: gate.reason,
        origin: gate.origin,
        reasonClaimed: params.reason,
        reasonNote: gate.note,
        corrects: params.corrects,
        figures: gate.figures,
        figureNote: gate.figureNote,
        gateOrigin: gate.gateOrigin,
      });
      if (!queued.ok) {
        return { content: [{ type: "text", text: `chat_post refused before queueing: ${queued.error}` }], details: { ok: false } };
      }
      const entry = queued.entry;
      if (queued.duplicateOf) {
        return {
          content: [
            {
              type: "text",
              text: `Not posted: this is the same text as ${entry.id}, ${entry.status}${entry.suppressedDuplicates ? `, ${entry.suppressedDuplicates} identical send(s) collapsed into it` : ""}. If it needs to go out again, say something different - the reader has already seen this.`,
            }
          ],
          details: { ok: true, duplicateOf: entry.id, status: entry.status, reason: gate.reason, origin: gate.origin, gateOrigin: gate.gateOrigin },
        };
      }
      // Wait a little for the bridge's ack, so the tool reports a delivery rather than an intention. The
      // bridge drains on its own timer; if it is restarting, this returns queued and that is the truth.
      const deadline = Date.now() + 6000;
      while (entry.status === "queued" && Date.now() < deadline) {
        if (signal?.aborted) break;
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      const where = entry.thread ? `thread ${entry.thread}` : `root of ${entry.space}`;
      if (entry.status === "delivered") {
        // The outbox id goes in the visible text, not only in `details`, because it is the handle a later
        // correction has to pass as `corrects:` - and a correction cannot be written without it.
        const flag = figureFlag(gate);
        return { content: [{ type: "text", text: `Posted to the ${where}. Chat message: ${entry.messageName || "(name not returned)"} (id ${entry.id})${flag ? ` ${flag}` : ""}` }], details: { ok: true, id: entry.id, messageName: entry.messageName, reason: gate.reason, origin: gate.origin, gateOrigin: gate.gateOrigin, note: gate.note, figures: gate.figures, figureNote: gate.figureNote } };
      }
      if (entry.status === "failed") {
        return { content: [{ type: "text", text: `The bridge will not post this (${where}): ${entry.error || "it gave up after " + entry.attempts + " attempts"}` }], details: { ok: false, id: entry.id, reason: gate.reason, origin: gate.origin, gateOrigin: gate.gateOrigin } };
      }
      const flag = figureFlag(gate);
      return {
        content: [{ type: "text", text: `Queued for the ${where} (id ${entry.id}) - the bridge has not confirmed the post yet. If it matters that it landed, check later or say it is queued.${flag ? ` ${flag}` : ""}` }],
        details: { ok: true, queued: true, id: entry.id, reason: gate.reason, origin: gate.origin, gateOrigin: gate.gateOrigin, note: gate.note, figures: gate.figures, figureNote: gate.figureNote },
      };
    },
  });

  // The person in the pane gets to see what the agent has been saying on their behalf.
  pi.registerCommand("chat-outbox", {
    description: "Show agent-initiated Chat posts queued or sent since this session started, including ones restored from the outbox journal",
    handler: async (_args, ctx) => {
      ctxRef = ctx;
      if (!outbox.length) {
        ctx.ui.notify("pi-chat-gateway: nothing outbound this session", "info");
        return;
      }
      const lines = outbox.slice(-10).map((o) => {
        const flags = [
          o.restoredAt ? "from journal" : "",
          o.reason ? `${o.reason}/${o.origin || "?"}` : "",
          o.figures?.unverified.length ? `unverified: ${o.figures.unverified.slice(0, 4).join(",")}` : "",
          o.error ? o.error.slice(0, 50) : "",
          o.suppressedDuplicates ? `x${o.suppressedDuplicates + 1}` : "",
        ]
          .filter(Boolean)
          .join(" ");
        return `${o.id} ${o.status}${flags ? ` (${flags})` : ""} ${o.space} ${o.text.replace(/\s+/g, " ").slice(0, 50)}`;
      });
      ctx.ui.notify(`pi-chat-gateway outbound (${outbox.length}):\n${lines.join("\n")}`, "info");
    },
  });
}

function cleanPrompt(text: string): string {
  return cleanTurnTokens(text.replace(MARKER, "")).replace(/\s+/g, " ").trim().slice(0, 80);
}

/** Removes every bridge turn marker from text, leaving whatever a person wrote around it intact. */
function cleanTurnTokens(text: string): string {
  return text.replace(TURN_TOKEN, "").replace(/[ \t]{2,}/g, " ");
}
