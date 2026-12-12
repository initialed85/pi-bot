# pi-bot

## Chat replies are read on a phone

Ed and Amy receive every pi-chat message on a mobile screen. Anything this session sends into Chat
(`chat_post`, and any reply the bridge relays) follows these rules. Code and terminal answers to Ed
directly are not covered by them.

These rules are not cosmetic. Measured on 2026-11-27, **five** of Ed's direct messages arrived between
07:33Z and 08:05Z while this session was doing long tool work: two of them started **1h02m** and **1h19m**
late, and three were still queued past their 30-minute ping (`agent started the turn ... waited`, and
`turn still queued`, in the bridge log 07:33Z to 08:53Z).

- Lead with the answer in one line. Supporting numbers go underneath, never in front of it.
- Data goes in a table or a nested bullet list. Never a paragraph that has to be re-read to find a figure.
- Keep lines short: a phone wraps around 40 characters, so rows and bullets must survive wrapping.
- No preamble, no restating the question, no "in summary" tail, no sign-off.
- Terse without losing meaning: drop hedges and adjectives, keep every number, name, commit and decision.
- **A default Chat answer is under ~120 words.** Long answers travel with long turns, and a turn is the unit
  of queueing: while one is running, every later message waits. Go long only when the content is a report,
  and then say in the first line that it is one.
- One subject per message. If a message carries three unrelated findings, it should have been three posts.
- **Publish first when the question is about a live state** - "is the deploy up?", "did the message arrive?",
  "what is the room temperature?". Say you are answering from the last known state rather than pretending you
  already measured it. This rule does **not** apply to a number: see the contract below.
- **A Chat message from a human is answered before deep work starts, not after.** Investigation that takes many
  tool calls belongs in a scheduled job or a background job; a waiting person gets a short answer first and a
  detail message when the work is done.
- A number that is arithmetic rather than measured says so, and a claim that has been retracted is corrected
  in the same day it was made.

## Measurement contract

A figure that goes into Chat is a claim Ed cannot check on a phone, and a correction is a second notification.
Before any number is published:

1. Count **events in a log written by the running process**, or issue the query live. Never count strings.
2. A figure that came from grepping a session transcript, a source map, `node_modules` or a doc is a figure
   about **files**, not about behaviour, and it does not get published. (`581 warm spends` was 291 toolResults
   plus 254 assistant messages of this agent's own prose saying `cache_warm`.)
3. Say which store counted what, in the post itself: `581 in bridge decisions.log over 24h`, not `581`.
4. **A written summary declares itself a summary.** Any file that records what was found rather than what is running gets a
   front block: `kind: investigation-summary`, `asOf:` (the moment the measurement was taken), `store:` (what was queried),
   and `re-measure: <the one command>` if the claim is time-sensitive. Without `kind:` a reader cannot tell a summary from
   a live reading, so it either re-runs the whole investigation to check one number or publishes the summary's number as if
   it had measured it. Both happened on 2026-12-01: a day-old "gate is not live" summary line was quoted as current state,
   and a teammate's answer had to be re-queried from scratch because nothing said where the data lived.
5. **A timestamp is a measurement too.** Take it from `date -u`, or from the timestamp field of the record you are already
   reading (a session transcript line, a log line, a git author date) - never from a clock in a context header or from a
   summary's window stamp. Measured at 03:11Z on 2026-12-01: this pod's `date -u` and Google's own clock agreed to one
   second (`curl -sI https://chat.googleapis.com` returned `Mon, 01 Dec 2026 03:11:59 GMT`), while the times I had been
   publishing were **8 h behind** - I wrote "at 17:41Z" for a message this session records at `01:44Z` - because I counted
   forward from a compaction stamp (`2026-11-30T17:37Z onward`) instead of reading a clock. Those wrong times are already
   in one Chat reply and in the prose of `1b7c9c4` and `6ba77a9`; the *author dates* on those same commits are correct, which
   is the whole point of the rule. `agents/investigator.md` makes a child run `date -u` first for exactly this reason, and
   when a teammate flagged a child's `asOf` as model-generated, the child was the one that was right.

## What the gateway will not let you publish

`chat_post` resolves `reason` from the origin of the running turn (`human|schedule|peer|correction`) and
overrides a self-reported one. In the pinned baseline window below - a closed window, `--until=` pins its right edge, so
the counts do not drift every hour they are quoted: 80 turns, 68 of them started by a peer wake, an ambient pulse or a
schedule; 36 posts, every one volunteering a `reason`, and the machine-origin ones saying `manual` anyway. (The same
`--since` with no `--until` over 30.40h is 106 turns and 40 posts; a figure that came from that run says so.)

- A **peer- or pulse-origin** post is held unless every figure in it was produced by a tool call in that same
  turn on a live store (`PI_CHAT_PEER_FIGURES`). Held means nobody has seen it.
- A **correction** must pass `corrects:` - an outbox id, a Chat message name, or a thread - and lands in that
  thread instead of opening as a second root claim. 21 of the 36 posts used correction wording and none named a
  target, so the requirement is enforced: correction wording from a machine turn with nothing named is
  **refused**, twice per run and then allowed with a note. Every successful `chat_post` reports the handles
  `corrects:` takes (`... Chat message: spaces/X/messages/Y (id Z)`), which is what makes a correction
  survivable. The outbox is journaled to `.local/outbox.jsonl`, so an outbox id, a message name and a thread
  all still resolve after `pi update --extensions` or a pod restart - until the entry falls out of the last 50
  or past the 7-day prune, after which only the Chat message name or the thread keep working.
- **Nothing waits for a human turn any more.** The gate stopped holding on 2026-12-03: a post it authorizes
  goes to the outbox immediately and the bridge sends it on its own clock. What replaced the hold is an
  **audit flag** - `checkFigures` writes `figures.matched`, `figures.unverified`, `noFigures` and a
  `figureNote` onto the outbox entry, and the post goes out either way (`PI_CHAT_PEER_FIGURES=strict|figures-only|off`;
  `hold` is still accepted as an alias of `strict`). `PI_CHAT_HOLD_MS_*`, `PI_CHAT_HOLD_TTL_MS` and
  `PI_CHAT_RELEASE_MAX` are no longer read, and a pre-Dec-3 journal record with `status: "held"` restores as
  queued. A **mixed** run - a person's turn that a wake then rode - is still gated as machine work; the record
  keeps both, `origin` (measured) and `gateOrigin` (what the gate used), so the audit trail does not lose who
  opened the run. Cost of the change, stated plainly: an unmeasured figure now reaches the phone instead of
  waiting for a turn that may never come, and the only record that it was unmeasured is the entry itself.
- An **identical body within 5 minutes** collapses into the earlier post, including a retry aimed at a
  different space. Rewording is not dedupe and is not meant to be. The window is journaled too, so it does not
  reopen when the gateway reloads.
- **Your final block does not reach Chat from a machine-origin turn** (`PI_CHAT_RELAY_MODE=strict`, the
  default in the bridge): the text of a run started by a peer wake, an ambient pulse, a schedule or an
  auto-resume is never posted into a room, and neither is a run that mixed machine work with a person's
  message. The one exception is the direct message of the person whose own message is in that run: a DM has
  one reader, there is no audience to protect, and silence plus a glyph blaming a teammate is the worse
  failure. If something needs saying from a machine turn, say it with `chat_post` - it goes out at once and
  carries the figure flag rather than a hold. The
  room cause was measured at 2026-12-01T03:53:58Z: Amy's room question (`cd71411570e1e483`) settled with 601
  characters of teammate-facing closure prose, because Pi merged her queued message into the run a home-ops
  wake had started.
- **An origin is anchored on who started the run.** `classifyOrigin` reads Pi's `customType` and pi-team-room's
  `turnOrigin`, and both are honoured for a real wake (`pi-team-room-wake`, `pi-team-room-pulse`,
  `schedule-run`, `auto-resume-prompt`). What is refused now is an *informational* injection -
  `pi-team-room-checkpoint` and `turn-stats` arrive inside a run that is already going and carry a guessed
  `turnOrigin`. Measured 2026-12-01T09:38:41Z (turn `c8c833544ce0cf20`, `origin=pulse`, `dm=true`,
  `personAsked=true`, 697 characters): a person's own DM answer was dropped because a checkpoint restatement
  re-labelled their turn as machine work. A wake that lands on a person's run marks it `mixed` and leaves
  `origin` alone; only an injection with no person in the run re-labels it.
- **A restart costs a delay, not a post.** The outbox is replayed from `.local/outbox.jsonl`
  (`PI_CHAT_OUTBOX_FILE`) at activation, so a queued post keeps its id, origin and figure verdict across a
  reload. One thing is deliberately not replayed: a post the bridge had claimed but never acked comes back
  **failed**, never re-sent - that state cannot be told apart from a delivery whose ack died with the process,
  and a second notification on a phone is worse than a retry that never happened. `/v1/state` reports
  `journal: {file, writable, records, restored}`, because a gateway that cannot write its journal keeps
  working and quietly loses the dedupe window and the figure verdicts.

`node --experimental-strip-types eval/publish-policy/replay.mjs --since=2026-11-29T20:53:00Z --until=2026-11-30T12:51:00Z`
replays the pinned baseline window. Measured 2026-12-10 against the no-hold gate (`figures=strict
corrections=thread dedupe=300s`, 80 turns, 36 `chat_post` calls): **17 sent, 21 refused**, no dedupe collapse,
and by turn origin `pulse 10/17`, `peer 11/18`, `human 0/1` blocked. The refusals are correction wording with
nothing named, not holds - there are none left to expire. Re-run it before quoting those numbers: they move
with the policy module. Change a threshold here, in the policy
module, and the replay together. Pass a transcript path (or set `$PI_SESSION_FILE`) when it matters which session is
being replayed: with neither, replay picks the **busiest** transcript rather than the newest file, because a
`pi --mode json` probe from another agent leaves a 40 KB transcript that would otherwise shadow this window and report
an empty run.

