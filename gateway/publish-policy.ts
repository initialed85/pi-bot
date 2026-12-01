/**
 * publish-policy.ts - the rules that decide whether a chat_post is allowed to speak now.
 *
 * Why this exists is a measurement, not a preference. Over the 24h window 2026-11-29T20:53Z ->
 * 2026-11-30T12:51Z, counted from pi-bot's own session transcript (15,315 entries) by the investigating
 * session in /workspace/woolworths-online-scraper/INVESTIGATION-2026-11-30-claim-churn.md:
 *
 *   - 36 chat_post sends, 32 distinct, and 23 of the 32 distinct posts OPENED as a correction,
 *     amendment or retraction. One new assertion to Ed's phone every ~72 minutes, median 15 minutes
 *     after the claim it unsays.
 *   - 25 turns posted; only 1 of those 25 was human-origin. 16 started on a peer wake, 8 on an ambient
 *     pulse. Nobody had asked a question; the bot spoke anyway.
 *   - The `581 warm spends` post went out at 10:03Z. At 09:55Z - eight minutes earlier, in the same
 *     session - the same agent had already established that those 581 hits were substring matches over
 *     its own prose. The post carried no figure that had been measured in its own turn.
 *   - 4 duplicate sends and 5 refusals retried into a second space, so the same text landed twice.
 *
 * So the failure is not reasoning, it is publishing: the previous rules asked the model to self-report
 * why it was speaking (`reason: "manual"` appeared 8 times in 36) and never checked the answer against
 * the turn that was actually running. Every function here is pure so the rules can be replayed against
 * a transcript instead of argued about.
 *
 * What this file does NOT do: it does not touch the bridge transport, the outbound HTTP contract's
 * existing fields, or the Workspace Events work. The bridge remains the only writer to Chat, and the
 * PI_CHAT_OUTBOUND_SPACES allowlist remains the real gate. A post held here is not lost; it is released
 * on the next human-origin turn.
 */

/** Where the running turn came from. Read from the transcript, never from the model's description of it. */
export type Origin = "human" | "pane" | "peer" | "pulse" | "schedule" | "resume" | "unknown";

/** The four reasons a post may carry. `manual` and `dry-run` are gone: they were self-reported. */
export type Reason = "human" | "schedule" | "peer" | "correction";

export const REASONS: readonly Reason[] = ["human", "schedule", "peer", "correction"];

/**
 * customType values Pi uses to inject machine-origin turns. These strings are the vocabulary the harness
 * actually writes (counted 2026-11-30 in this session's own transcript: pulse 316, wake 193,
 * schedule-run 19, auto-resume-prompt 10, attach 1), and `pi on message_start` hands them to us verbatim.
 */
const MACHINE_ORIGIN: Record<string, Origin> = {
  "pi-team-room-wake": "peer",
  "pi-team-room-attach": "peer",
  "pi-team-room-pulse": "pulse",
  "schedule-run": "schedule",
  "auto-resume-prompt": "resume",
};

/**
 * Injections that are informational rather than a wake: they arrive inside a run that is already going and
 * say nothing about who started it. They must not be allowed to re-decide a turn's origin.
 *
 * Measured 2026-12-01T09:38:41Z (bridge log, turn c8c833544ce0cf20, `origin":"pulse","chars":697,
 * "dm":true,"personAsked":true`): pi-team-room restates the current checkpoint into every run it attends,
 * and stamps that entry `details.turnOrigin: "pulse"` - a guess about the run, not a wake. Any human Chat
 * turn that took a checkpoint was re-classified as machine work and its answer was dropped in silence.
 */
const ORIGIN_NEUTRAL = new Set<string>(["pi-team-room-checkpoint", "turn-stats"]);

export function isOriginNeutral(customType: string): boolean {
  return ORIGIN_NEUTRAL.has((customType || "").trim());
}

/** Runs that exist because a human said something - in Chat, or at a keyboard. */
export function isPersonOrigin(origin: Origin): boolean {
  return origin === "human" || origin === "pane";
}

/**
 * What the *publish gate* treats a run as, for the rules that ask "could a person be waiting for this?".
 * A mixed run carries a wake nobody asked about alongside a person's message, so an unprompted post from it
 * cannot claim the human pass. The relay decision is separate and space-shaped (a DM relays, a room does
 * not - see `internal/bridge/bridge.go`), so this must not be read as "a mixed run is never answerable".
 */
export function gateOrigin(origin: Origin, mixed?: boolean): Origin {
  return mixed && isPersonOrigin(origin) ? "peer" : origin;
}

/**
 * classifyOrigin says who is talking, from the turn itself.
 *
 * `source: "chat"` means the bridge forwarded a message carrying a `[pi-chat:<id>]` turn token, which only
 * a human on the allowlist can produce - that is a human turn whatever else is in the text. A pane turn is
 * the person at the terminal. Anything Pi injected under a machine customType is not a person.
 *
 * The fallback strings (not just customType) exist because a peer wake also arrives appended to a real user
 * message, and because the 24h sample shows Pi delivering some of these as plain text.
 */
export function classifyOrigin(input: { source?: string; customType?: string; turnOrigin?: string; text?: string }): Origin {
  if (input.source === "chat") return "human";
  // An informational injection carries its own guess at the run's origin; it is not evidence about the run.
  if (isOriginNeutral(input.customType || "")) return "unknown";
  // pi-team-room v0.3.0 labels the run it woke you for, and says so in the injected entry (`turnOrigin`).
  // Prefer the label over our own reading of `customType`; fall back to it, because a pod on 0.2.0 sends
  // neither and the two versions are expected to coexist while the fleet rolls.
  const labelled = (input.turnOrigin || "").trim().toLowerCase();
  if (labelled === "human" || labelled === "pane" || labelled === "peer" || labelled === "pulse" || labelled === "schedule" || labelled === "resume") {
    return labelled;
  }
  const ct = (input.customType || "").trim();
  if (MACHINE_ORIGIN[ct]) return MACHINE_ORIGIN[ct];
  const head = (input.text || "").trim().slice(0, 240);
  if (/^\[Team inbox\b/.test(head) || /\bpi-team-room-wake\b/.test(head)) return "peer";
  if (/^Team pulse\b/.test(head) || /\bpi-team-room-pulse\b/.test(head)) return "pulse";
  if (/^\(auto-resume\)/.test(head)) return "resume";
  if (/^Review .*Work in\b/.test(head) || /\bscheduled prompt\b/i.test(head)) return "schedule";
  if (input.source === "pane") return "pane";
  return "unknown";
}

/** Maps a turn's origin onto the reason a post may claim. Origin wins over self-report, always. */
export function reasonFromOrigin(origin: Origin): Reason {
  switch (origin) {
    case "human":
    case "pane":
      return "human";
    case "schedule":
    case "resume":
      return "schedule";
    case "peer":
    case "pulse":
      return "peer";
    default:
      return "peer";
  }
}

export interface ReasonDecision {
  reason: Reason;
  /** What the caller asked for, kept so the log shows the override rather than hiding it. */
  claimed?: string;
  note: string;
}

/** Legacy spellings the tool accepted before the enum existed. */
const LEGACY: Record<string, Reason | null> = {
  manual: null, // resolves to the turn's origin - that is the entire point of the change
  resume: "schedule",
  scheduled: "schedule",
  cron: "schedule",
  peer: "peer",
  correction: "correction",
  retraction: "correction",
  amend: "correction",
  amendment: "correction",
  human: "human",
  chat: "human",
};

/**
 * decideReason resolves what the model asked for against what the turn actually is.
 *
 * A human-origin turn may say anything and gets `human`. A machine-origin turn that self-reports
 * "manual" or "human" is overridden: that self-report is exactly the 28-of-36 case where `reason` said
 * nothing about who asked. `correction` is the one reason a machine turn may claim for itself, because it
 * is also the only one with a routing rule attached (see resolveCorrection).
 */
export function decideReason(input: { reason?: string; origin: Origin }): ReasonDecision {
  const claimed = (input.reason || "").trim().toLowerCase();
  const fromOrigin = reasonFromOrigin(input.origin);
  if (claimed === "correction") return { reason: "correction", claimed, note: "correction: must land in the thread it corrects" };
  if (input.origin === "human" || input.origin === "pane") {
    return { reason: "human", claimed, note: "human-origin turn" };
  }
  if (claimed && claimed !== "manual" && claimed !== "human" && claimed !== fromOrigin && LEGACY[claimed] != null) {
    // An explicit and honest machine claim is kept (a schedule job saying "schedule" is fine).
    return { reason: LEGACY[claimed] as Reason, claimed, note: `origin ${input.origin}, claimed ${claimed}` };
  }
  if (claimed && claimed !== fromOrigin) {
    return { reason: fromOrigin, claimed, note: `overrode reason ${JSON.stringify(claimed)}: this turn is ${input.origin}-origin, not human` };
  }
  return { reason: fromOrigin, claimed: claimed || undefined, note: `origin ${input.origin}` };
}

/**
 * figuresOf pulls the numeric claims out of a post, normalised.
 *
 * "1,260" and "1260" must compare equal, and both sides of "23/32" are counted: a ratio is a claim with two
 * numbers in it, which is exactly how the baseline in this file is written. A post that carries no number at
 * all is a different case from one that carries an unverified number, so callers get both.
 *
 * Dates and clock times are stripped first. "2026-11-30T10:03Z" is not a claim about the world and would
 * otherwise corroborate itself against any log line.
 *
 * Small figures corroborate easily - "5" appears in nearly any tool output. That is deliberate: the rule
 * exists to catch an invented measurement (581, 1,260, 199), not to audit a price list.
 */
const DATEISH = /\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?Z?)?|\d{1,2}:\d{2}(:\d{2})?(\.\d+)?/g;

export function figuresOf(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const stripped = (text || "").replace(DATEISH, " ");
  for (const m of stripped.match(/\d[\d,]*(?:\.\d+)?/g) || []) {
    const norm = m.replace(/,/g, "");
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

/** All the numbers a turn's tool output actually contained, normalised the same way. */
export function numberSet(toolTexts: Iterable<string>): Set<string> {
  const set = new Set<string>();
  for (const t of toolTexts) {
    const re = /\d[\d,]*(?:\.\d+)?/g;
    for (const m of t.match(re) || []) {
      const norm = m.replace(/,/g, "");
      if (norm) set.add(norm);
    }
  }
  return set;
}

/**
 * What does not count as a measurement.
 *
 * This is the three-line contract from AGENTS.md turned into a predicate, and it is the rule that actually
 * catches the `581` post. That number was real - a grep did print 581 - but what it counted was 291
 * toolResults and 254 assistant messages of the agent's own prose quoting `cache_warm`, not 581 events.
 * Checking the *input* to the tool call rather than the output is what makes that judgeable at the moment a
 * post is queued: counting strings inside a transcript, a source map, a doc or another pod's files produces
 * a figure about files, and a figure about files is not evidence about behaviour.
 */
const NON_CORROBORATING = [
  /\/\.pi\/agent\/sessions\b/, // any session transcript, including this agent's own
  /\bsessions\//, // Pi's session store, wherever a pod mounts it
  /--workspace-/, // the directory name every Pi session file carries
  /\/node_modules\//, // shipped builds: prose and comments, not events
  /\.js\.map\b|\.map\b/, // source maps embed the original text
  /\.(md|txt|rst)\b/, // documentation
  /\bdist\//, // build output rather than a running process
  /\/tmp\//, // scratch copies of somebody else's evidence
  /\bhack\/|fixture|writer-proof/, // an artifact made to be counted is not a measurement
];

/** Paths a *process* writes, which is what makes a file's contents evidence rather than prose. */
const LOG_SOURCED = /\/var\/log\/|\/var\/[a-z-]+\/[a-z-]*log|\/logs\/|\bkubectl logs\b|\.log\b/i;

export function corroborates(argsText: string): boolean {
  const t = argsText || "";
  if (NON_CORROBORATING.some((re) => re.test(t))) return false;
  // A .jsonl is somebody's artifact - a session transcript, a proof file, a dump - unless it is being read
  // from where a running process writes its logs. That distinction is the whole 581 lesson.
  if (/\.jsonl\b/.test(t) && !LOG_SOURCED.test(t)) return false;
  return true;
}

export interface FigureVerdict {
  /** True when the post may go out under the figure rule. */
  ok: boolean;
  /** Figures in the post that appear in this turn's own tool output. */
  matched: string[];
  /** Figures in the post that do not. */
  unverified: string[];
  /** The post contains no figure at all. */
  noFigures: boolean;
  reason: string;
}

/**
 * checkFigures is the rule that would have stopped the `581` post.
 *
 * A peer- or pulse-origin post is allowed to state a number only if that number was produced by a tool call
 * in the same turn. `mode`:
 *   - "hold"        (default) a peer-origin post with no figure at all is held too. In the 24h sample every
 *                     one of the 8 pulse-turn posts was prose that corrected an earlier claim, so prose is
 *                     not automatically safe.
 *   - "figures-only" only an unverified number holds the post; a numberless post goes.
 *   - "off"         the rule logs and permits (for measuring what it costs before believing it).
 */
export function checkFigures(input: { text: string; toolTexts: Iterable<string>; mode?: "hold" | "figures-only" | "off" }): FigureVerdict {
  const mode = input.mode ?? "hold";
  const figures = figuresOf(input.text);
  const set = numberSet(input.toolTexts);

  const matched = figures.filter((f) => set.has(f));
  const unverified = figures.filter((f) => !set.has(f));
  const noFigures = figures.length === 0;
  if (mode === "off") {
    return { ok: true, matched, unverified, noFigures, reason: `figure rule off (matched ${matched.length}, unverified ${unverified.length})` };
  }
  if (unverified.length) {
    return { ok: false, matched, unverified, noFigures, reason: `${unverified.length} figure(s) not produced by this turn's tool output: ${unverified.slice(0, 6).join(", ")}` };
  }
  if (noFigures) {
    if (mode === "hold") return { ok: false, matched, unverified, noFigures, reason: "no figure in the post to check against this turn" };
    return { ok: true, matched, unverified, noFigures, reason: "numberless post, permitted under figures-only" };
  }
  return { ok: true, matched, unverified, noFigures, reason: `${matched.length} figure(s) match this turn's tool output` };
}

export interface DedupeInput {
  space: string;
  text: string;
  at: number;
  status?: string;
  id?: string;
}

/** Collapse whitespace so a reworded line break does not defeat the comparison. */
export function normaliseText(text: string): string {
  return (text || "").replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * duplicateOf finds an earlier post with the same body inside the window.
 *
 * Matched on text alone, deliberately ignoring `space`: the defect this exists for is a post refused for
 * one space and retried into another, which arrives on Ed's phone as the same sentence twice. Two spaces
 * genuinely needing the same sentence inside five minutes is rarer than that, and the caller can say
 * `PI_CHAT_DEDUPE_MS=0` if it ever bites.
 */
export function duplicateOf<T extends DedupeInput>(prior: T[], input: { space: string; text: string }, now: number, windowMs: number): T | undefined {
  if (windowMs <= 0) return undefined;
  const mine = normaliseText(input.text);
  if (!mine) return undefined;
  for (let i = prior.length - 1; i >= 0; i--) {
    const o = prior[i];
    if (now - o.at > windowMs) continue;
    if (o.status === "failed" || o.status === "expired") continue;
    if (normaliseText(o.text) === mine) return o;
  }
  return undefined;
}

/**
 * Wording that means "what I told you earlier was wrong". It never *routes* a post - routing is the
 * `corrects:` argument, and guessing a target from prose would attach a correction to the wrong claim. What
 * it does now is demand the argument exists: 21 of the 36 posts in the pinned window opened with this wording and
 * not one named its target, so an optional `corrects:` was a mechanism that never fired.
 */
const CORRECTION_OPENER =
  /^\s*(?:\*\*|#)?\s*(?:same-day\s+)?(?:final\s+)?(?:second\s+|third\s+)?(?:correction|correcting|retract\w*|retir\w*|amend\w*|addendum|fixing|backing\s+out|closing\s+the\s+loop)/i;

/** Does this body read like a correction of something already said? */
export function looksLikeCorrection(text: string): boolean {
  return CORRECTION_OPENER.test(text || "");
}

/**
 * A machine-origin post that reads like a correction, with nothing named as its target: refused, so the
 * model supplies `corrects:` and the correction lands in the thread of the claim it unsays instead of opening
 * as a second root assertion in front of a phone. Bounded per turn by the caller (default 2 refusals), so a
 * post that merely *sounds* like a correction still gets out; a human-asked turn is never argued with, and a
 * post that declares `reason: correction` is handled by `resolveCorrection` instead.
 */
export function correctionNeedsHandle(input: { origin: Origin; reason: Reason; text: string; thread?: string; corrects?: string }): boolean {
  if (input.reason === "correction") return false;
  if (input.thread || (input.corrects || "").trim()) return false;
  if (!looksLikeCorrection(input.text)) return false;
  return input.origin === "peer" || input.origin === "pulse" || input.origin === "schedule" || input.origin === "resume";
}

export interface CorrectionSource {
  id?: string;
  space?: string;
  thread?: string;
  messageName?: string;
  status?: string;
}

export type CorrectionVerdict =
  | { ok: true; space?: string; thread?: string; via: string }
  | { ok: false; error: string };

/**
 * resolveCorrection keeps a correction inside the conversation it belongs to.
 *
 * `corrects` accepts a thread resource, an outbox id, or a Chat message name, because those are the three
 * handles an agent can actually see. Mode "thread" (default) refuses an unthreadable correction instead of
 * quietly posting a new root assertion - a root post is what produced the 23-of-32 pattern. Mode "legacy"
 * is the old behaviour, kept so the gate can be measured against the baseline it replaced.
 */
export function resolveCorrection(input: {
  space: string;
  thread?: string;
  corrects?: string;
  outbox: CorrectionSource[];
  mode?: "thread" | "legacy";
}): CorrectionVerdict {
  const mode = input.mode ?? "thread";
  const explicit = (input.thread || "").trim();
  if (explicit && !/^spaces\/[^/]+\/threads\/[^/]+$/.test(explicit)) {
    return { ok: false, error: `thread must look like "spaces/…/threads/…" (got ${JSON.stringify(explicit)})` };
  }
  if (mode === "legacy") {
    return explicit ? { ok: true, space: input.space, thread: explicit, via: "explicit thread (legacy mode)" } : { ok: true, space: input.space, via: "legacy mode permits a root correction" };
  }
  const handle = (input.corrects || "").trim();
  if (!handle) {
    return explicit
      ? { ok: true, space: input.space, thread: explicit, via: "explicit thread" }
      : {
          ok: false,
          error:
            'a correction names what it corrects: pass corrects: "<outbox id>", "<spaces/…/messages/…>" or "<spaces/…/threads/…>". It will be posted in that thread, not as a new root message.',
        };
  }
  if (/^spaces\/[^/]+\/threads\/[^/]+$/.test(handle)) return { ok: true, thread: handle, via: "corrects is a thread" };
  const entry = input.outbox.find(
    (o) => o.id === handle || o.messageName === handle || (o.messageName || "").endsWith(`/messages/${handle}`) || (o.id || "").startsWith(handle),
  );
  if (!entry) {
    return { ok: false, error: `corrects: ${JSON.stringify(handle)} matches no post this session has sent (ids are in /chat-outbox). Name the post, or pass its thread.` };
  }
  if (entry.thread) return { ok: true, space: entry.space, thread: entry.thread, via: `corrects ${entry.id}` };
  if (entry.messageName) {
    const leaf = entry.messageName.split("/messages/")[1] || "";
    // A Chat message name carries its thread in the leaf's prefix (c.abc -> threads/abc) for threaded
    // sends; a root send has no thread to inherit, so we say so rather than inventing one.
    const derived = leaf.startsWith("c.") ? leaf.slice(2) : "";
    if (derived && (entry.space || "").match(/^spaces\//)) {
      return { ok: true, space: entry.space, thread: `${entry.space}/threads/${derived}`, via: `derived from corrected message ${entry.messageName}` };
    }
  }
  return {
    ok: false,
    error: `the post being corrected (${entry.id}) went to the root of ${entry.space}, which has no thread to carry a correction. Post the correction where the reader is: pass thread: "spaces/…/threads/…" of the conversation it belongs to.`,
  };
}

/** Is this reason subject to the figure rule? Peer and pulse turns are the ones that speak unasked. */
export function figureRuleApplies(reason: Reason): boolean {
  return reason === "peer";
}

/**
 * How long a held post stays worth releasing, by the origin of the turn that made it.
 *
 * A hold is not a queue with no deadline: the only thing that releases one is a human-origin turn, and in the
 * pinned baseline window there was 1 human turn in 106. A day-long hold therefore delivers "before Ed decides
 * on warming", "he reads it tonight" and the rest of that class as a stale assertion *after* the decision it
 * was waiting for - the behaviour the gate exists to remove, just deferred. Peer- and pulse-origin claims about
 * those subjects die in hours, so their lifetime is 90 minutes; a scheduled job's finding stays relevant across
 * a day, so 6 hours; a figure a person asked for holds for the day. `overrides` is the operator's per-origin
 * knob, which is also what makes the lifetime short enough to test.
 */
export function holdLifetimeMs(origin: Origin, overrides: Partial<Record<Origin, number>> = {}): number {
  const fromEnv = overrides[origin];
  if (Number.isFinite(fromEnv) && (fromEnv as number) > 0) return fromEnv as number;
  if (origin === "peer" || origin === "pulse" || origin === "resume") return 90 * 60_000;
  if (origin === "schedule") return 6 * 3600_000;
  return 24 * 3600_000;
}

/**
 * How many held posts one human turn may release. Releasing every one of them is the burst this gate was built
 * to stop, arriving by the back door: nine held claims flushing onto a phone in a single turn is a worse
 * version of the thing we removed, so a turn takes the oldest three and the rest keep their own deadlines.
 */
export const RELEASE_MAX_PER_TURN = 3;
