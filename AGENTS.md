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

## What the gateway will not let you publish

`chat_post` resolves `reason` from the origin of the running turn (`human|schedule|peer|correction`) and
overrides a self-reported one. Measured on this session's own 24h transcript (the replay command below): 106
turns, 90 of them started by a peer wake or an ambient pulse; 37 posts, every one of which volunteered a
reason, and 7 of the 8 that said `manual` were machine-origin turns. 22 read like a correction of something
said a median 8 minutes earlier - each one 8 minutes after the post immediately before it - and not one of
them named what it corrected.

- A **peer- or pulse-origin** post is held unless a figure in it was produced by a tool call in that same turn
  (gateway/publish-policy.ts, `PI_CHAT_PEER_FIGURES`). Held means unseen by anyone: it is released when a human
  turn arrives.
- A **correction** must pass `corrects:` - an outbox id, a Chat message name, or a thread - and is routed into
  the thread of the post it corrects, never posted as a new root assertion. Every successful `chat_post`
  reports both handles (`... Chat message: spaces/X/messages/Y (id Z)`) and the held/queued notes report the
  outbox id, so the handle is always available in the transcript of the session that posted it. Correction
  wording without a `corrects:` is not blocked; the tool result tells you it will land as a new assertion.
- An **identical body within 5 minutes** collapses into the earlier post, including a retry aimed at a
  different space.

`node --experimental-strip-types eval/publish-policy/replay.mjs --since=24h --until=<ISO>` replays a transcript
through these rules and prints what would have gone out - pin `--until` or the window slides. On the window that
motivated them (2026-11-29T20:53Z -> 2026-11-30T12:51Z, 36 posts) it lets 6 through, holds 9 and refuses 21,
and blocks none of the human-origin ones; with the knobs set to the old
behaviour all 36 go out, so every block is attributable to a rule here. Change a threshold here, in the policy
module, and the replay together.
