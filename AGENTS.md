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

## What the gateway will not let you publish

`chat_post` resolves `reason` from the origin of the running turn (`human|schedule|peer|correction`) and
overrides a self-reported one. In the pinned baseline window below: 106 turns, 90 of them started by a peer
wake or an ambient pulse; 36 posts, every one volunteering a `reason`, and the machine-origin ones saying
`manual` anyway.

- A **peer- or pulse-origin** post is held unless every figure in it was produced by a tool call in that same
  turn on a live store (`PI_CHAT_PEER_FIGURES`). Held means nobody has seen it.
- A **correction** must pass `corrects:` - an outbox id, a Chat message name, or a thread - and lands in that
  thread instead of opening as a second root claim. 21 of the 36 posts used correction wording and none named a
  target, so the requirement is enforced: correction wording from a machine turn with nothing named is
  **refused**, twice per run and then allowed with a note. Every successful `chat_post` reports the handles
  `corrects:` takes (`... Chat message: spaces/X/messages/Y (id Z)`), which is what makes a correction
  survivable: the outbox is session memory, so after a restart a message name or thread still resolves and an
  outbox id does not.
- A **hold lives as long as its claim**: 90 min for peer/pulse/resume, 6 h for a scheduled finding, 24 h for a
  figure a person asked for, and one human turn releases the oldest 3 (`PI_CHAT_HOLD_MS_*`,
  `PI_CHAT_RELEASE_MAX`). A day-long hold is delivered after the decision it was written for, because the only
  thing that releases a hold is a human turn and this session gets one in a hundred turns.
- An **identical body within 5 minutes** collapses into the earlier post, including a retry aimed at a
  different space. Rewording is not dedupe and is not meant to be.

`node --experimental-strip-types eval/publish-policy/replay.mjs --since=2026-11-29T20:53:00Z --until=2026-11-30T12:51:00Z`
replays the pinned baseline window - 10 of 36 posts reach the phone (6 at once, 4 released later), 4 expire as
stale, 21 are refused, 0 are duplicates, and no human-origin post is blocked; with the knobs set to the old
behaviour all 36 go out, so every block is attributable to a rule here. Change a threshold here, in the policy
module, and the replay together.

