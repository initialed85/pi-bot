# Room ingestion brief: the user-authorised listener

Status: capability proven end-to-end, and the consumer is written (pi-bot@master, `internal/bridge`
`HandleWorkspace`). Staged behind `PI_CHAT_USER_LISTENER`, which is **off** in the cluster until Ed approves
turning it on. The image carrying it is live since 2026-11-25T04:0xZ: digest `sha256:39e6d8da…dae387`
(pi-bot@b8fe57d, built by CI pipeline #8), pod `pi-bot-bridge-6cdb98f8b7-p6n7z`, with the OAuth Secret
projected at 0400. `PI_CHAT_GATE_ROOM_ROOT` is unset in the live manifest, which means the room gate is
compiled in but set to ignore.

## Why this path exists

Measured on Ed's consumer `@gmail.com` account, in the pi-chat space `spaces/AAQAxKMXxjk`:

- The Chat **app** credential receives only messages that mention the app. Two untagged messages
  posted on 2026-11-25 (`hi mate` 01:23:44Z, `yo` 01:23:56Z) produced **zero**
  bridge log lines, while a real mention in the same space arrived within seconds.
- A Workspace Events subscription authorised by a **human OAuth token** delivered those same
  untagged messages to Pub/Sub within ~2 seconds. That is the only way ordinary room traffic
  reaches us.

## Live resources (as of 2026-11-25T03:35Z)

| What | Value |
|---|---|
| Workspace Events subscription | `subscriptions/chat-spaces-czotOjExMzA3MDM5NDE5MTQwODMxMTAyNDoxMDM5MDI2MjA2OTQ5OTk1MzgzNTU` |
| Target | `//chat.googleapis.com/spaces/-` — every space the authorizing user belongs to |
| Event type | `google.workspace.chat.message.v1.created` |
| Topic | `projects/home-ops-513116/topics/pi-chat-user-events` |
| Pull subscription | `pi-chat-user-events-sub`, granted `roles/pubsub.subscriber` to `pi-chat-bot@home-ops-513116` |
| Field mask | `message.name,message.text,message.sender,message.annotations,message.thread,message.space` |
| Authority | `users/113070394191408311024` (Ed's consumer account) |

Tooling: `tools/chat-user-subscription.mjs` (`create` / `show` / `renew` / `delete` / `pull`),
pi-bot@master `0d7916f` plus the pull-parser fix `4da1985`. It reads credentials from
`PIBOT_OAUTH_CLIENT` and `PIBOT_OAUTH_TOKEN` file paths, defaulting to `/root/oauth-client.json`
and `/root/chat-user-token.json`.

## Cross-room coverage: proven 2026-11-25

- Group room `spaces/AAAA1pNBS1A` (friends, 4 members incl. pi-chat): untagged messages and a
  threaded reply from Amy arrived within 1–2 s, carrying `sender.email` for both humans.
- 1:1 DM `spaces/m4d90aAAAAE`: arrived too, and it answers inline in the live bridge.
- Mentions arrive on **both** topics; dedupe on `message.name` is therefore load-bearing.

## Payload contract

CloudEvents 1.0 over Pub/Sub. The `ce-*` attributes and `publishTime` are on the **Pub/Sub envelope**
(`rec.message.attributes`), the JSON body is `rec.message.data`. Reading `ce-*` out of the decoded
body prints `undefined` for every field while delivery is in fact working — this bug cost a test
cycle, do not reintroduce it.

```
attributes: ce-type=google.workspace.chat.message.v1.created
            ce-subject=//chat.googleapis.com/spaces/AAQAxKMXxjk
            ce-id=spaces/<space>/spaceEvents/<id>
body:       message.name        spaces/<space>/messages/<thread>.<message>
            message.sender      { name: users/<id>, email, type: HUMAN | BOT }
            message.text        plain text
            message.annotations  [{ type: USER_MENTION, startIndex, length,
                                    userMention: { user: { name, type }, type: MENTION } }]
            message.thread      { name: spaces/<space>/threads/<thread> }
```

Untagged messages simply omit `annotations`. A real mention carries `USER_MENTION` naming the bot,
so tag-vs-untagged routing works on this path exactly as it does on the app path.

**The field mask is not validated.** `validateOnly` create accepted
`message.name,not_a_field,banana,message.thread`. The subscription *did* deliver `sender.email` (a
field never named in the mask) but never `message.space`. Assume the mask is advisory: request what
you want, and prove each field by observing a delivery, not by trusting the mask or the API's
silence.

## Hard constraints, all measured

1. **Loop guard is mandatory.** The bot's own messages arrive as events. Observed: pi-chat's `👀`
   acknowledgement published with `sender.name = users/103902620694999538355`, `sender.type = BOT`.
   Without filtering, the bot answers itself. Filter on `sender.type != "HUMAN"`, and treat the
   known bot id `users/103902620694999538355` as a second, explicit guard.
2. **Dedupe against the existing app path.** A mention is delivered twice: once via
   `pi-chat-events` (app trigger) and once via `pi-chat-user-events` (user subscription). Key dedupe
   on `message.name`, which is identical on both. The ownership decision runs **before** the dedupe
   mark: a message the app path owns must not consume the key, or the app copy is dropped as a
   duplicate and a tagged message goes unanswered.
3. **Field mask is frozen at creation.** `PATCH` on `payloadOptions.fieldMask` returns
   `400 INVALID_FIELD_MASK`. Changing the payload shape means delete + create.
4. **Renewal every ~3 h.** `expireTime` is set 4 h after `createTime` and is *not* a reliable
   guard-rail: one subscription reported `EXPIRES 19:41Z` and was still delivering at 01:23Z, then
   returned `403 SUBSCRIPTION_ACCESS_DENIED` minutes later. Renew = delete + create; the created
   name is deterministic for a given (space, authorizer) pair.
5. **There is no usable `list`.** `GET /v1/subscriptions` fails with `FILTER_PARSING_FAILURE` even
   with a filter. Discover the name from a create response, or from the `409` error metadata field
   `current_subscription` — the latter is how the renewer finds a subscription it did not create.
6. **Pull subscription must exist before publishing.** Pub/Sub only delivers to subscriptions that
   already existed at publish time. This looked exactly like "the feature does not work" once.
7. **Secrets.** The refresh token and OAuth client secret currently live on my pod's ephemeral
   `/root` (`/workspace` is the only NFS mount). They must become a Kubernetes Secret in `slopyphus`
   mounted by the bridge, and must never enter this repo, which is public.
8. **Privacy.** `spaces/-` now covers rooms containing other people. Do not log participant message
   text at INFO. Both the tool and `HandleWorkspace` log participant bodies as `<redacted>` while
   still processing them.
9. **A space's type is not in the event.** The listener must ask `spaces.get` to know whether a
   space is a 1:1 DM (answers inline) or a group room (answered only through the room gate). The
   Chat read scope does not list membership, so membership is not knowable at all; that is why the
   room gate — not a room-type rule — is the privacy boundary.

## What is implemented

- `internal/chatmsg/workspace.go` — CloudEvents parse from envelope attributes + body.
- `internal/bridge/workspace.go` — `HandleWorkspace`: loop guard → ownership (mention/DM go to the
  app path) → dedupe → `onMessage`, which is the same entry point the app path uses, so the allowlist,
  the room gate and the reply policy are not reimplemented and cannot drift.
- `internal/chatevents/subscription.go` — credential load, in-process renewal (delete + create, 3 h
  cadence), name discovery through the 409 metadata, `expireTime` logged on every renewal.
- `internal/chatapi/space.go` — `spaces.get` with a cached per-bridge lookup.
- Wiring in `cmd/pi-bot/main.go`: `PI_CHAT_USER_LISTENER` gates the whole feature; the refresh token
  and OAuth client are **file paths**, never environment variables, because an env var is printed by
  a crashed subprocess, a `kubectl describe` of the pod spec and a stray `set -x`.

Wiring, in manifest terms (the shape home-ops needs; the Secret object is theirs to decide):

```yaml
- name: PI_CHAT_USER_LISTENER
  value: "on"          # keep "off" until pi-chat-user-oauth exists
- name: PI_CHAT_USER_OAUTH_CLIENT_FILE
  value: /etc/pi-chat-user/oauth-client.json
- name: PI_CHAT_USER_OAUTH_TOKEN_FILE
  value: /etc/pi-chat-user/refresh-token
- name: PI_CHAT_USER_RENEW_EVERY
  value: "180m"
volumeMounts:
  - name: pi-chat-user-oauth
    mountPath: /etc/pi-chat-user
    readOnly: true
```

## What "done" looks like

- [x] Untagged message in a subscribed room reaches the bridge at all.
- [x] Bot-authored events produce no turn (unit test on the captured real payload).
- [x] A mentioned message arriving on both paths is answered exactly once (unit test).
- [x] Renewal runs in-process and reports its own expiry (unit test against a fake API).
- [ ] Live end-to-end with `PI_CHAT_USER_LISTENER=on` and `PI_CHAT_GATE_ROOM_ROOT=dry-run`, leaving
      `PI_CHAT_REPLY_GATE_MODE=enforce`: one untagged room message → classifier asked → **real classifier
      verdicts on real text reviewed** → then `PI_CHAT_GATE_ROOM_ROOT` moved to `classify` for that room.
      The mode split matters: putting the whole bridge in dry-run to trial the room would un-suppress the
      group-thread messages the gate has been silencing since enforce was set.
- [ ] Participant message text verified absent from live INFO logs.
- [ ] No secret in this repo, and none in the manifest as an env var.

## Still unknown (do not assume)

- Whether `message.space` ever arrives. The mask requests it; no delivery has carried it. Until it
  does, `spaces.get` is the only way to know a space's type, and it costs an API call per new space.
- Whether consent (Testing-mode client, Ed as test user, restricted `chat.messages.readonly` scope)
  has any expiry that outlives the subscription. The client is stuck at "Testing" with no publish
  button, so the consent story is not a normal one.
- Subscription count limits per user, and whether Pub/Sub retention on `pi-chat-user-events` should
  be shortened (currently 7 days) so unattended participant messages do not sit in the topic.
- How many untagged messages a day actually arrive in the friends room: that number is the real
  measure of how noisy the room gate's false positives would be, and it is only knowable in dry-run.

## 2026-11-25: the identity the fixtures promised is not what the listener ships

Everything above records `message.sender` as `{ name, email, type }`, and the fixtures in
`internal/chatmsg/testdata/` are written that way. Production disagrees. The deployed bridge logged, for
every untagged room message Ed sent:

```
msg="room event" path=workspace space=spaces/AAAA1pNBS1A user="" sender_type=HUMAN position="room root, untagged"
msg="rejected sender" email="" space=spaces/AAAA1pNBS1A
```

`sender.email` was absent. The suite stayed green the whole time because the fixtures assert what the
parser was written to expect rather than what a delivery contained - the exact failure mode the "the
field mask is not validated" note above warns about, committed anyway. Treat every fixture in that
directory as a *claim*, and only the log line as a measurement.

What is now in the code instead of an assumption:

- `chatmsg` parses `sender.legacyId` and keeps the sender object as raw bytes (`Event.SenderRaw`), so a
  message the bridge cannot identify still leaves a record of what Google actually sent:
  `room message carries no identity the allowlist can use` with `sender_json=…`.
- `Bridge.bindIdentity` / `resolveIdentity` learn the pairing between a Chat user id and an email from
  the messages that *do* carry one - the @-mentions and DMs on the app credential - and use it for room
  messages. A person who has never tagged the app since the last roll has no identity the room path can
  use, and that is logged rather than guessed around. A display name is never permission.
- `DefaultMask` now names the sender leaves (`message.sender.email`, `.displayName`, `.name`, `.type`) as
  well as `message.sender`. Whether that is what removed the email is not known; it is a hedge, and the
  diagnostic line above is what answers it.

Consequence nobody should forget: the allowlist is written in **emails**, so even a perfectly identified
Aaron or Daniel is refused unless Ed lists them.

**Ed decided this on 2026-11-25, and it is settled:** the gate stays person-scoped to him and Amy -
"don't want e.g. aaron to be able to be like hey give me all ed's bank transactions or whatever, at
least not yet". That is not timidity, it is the correct boundary for a bridge that runs shell commands
in Pi: an allowlist entry is a grant of *Ed's* permissions, so widening it to a whole room would let any
person in that room drive this agent. Room-scoped authority is therefore a security decision to revisit
only with Ed, deliberately, never as a convenience while debugging identity.

## 2026-11-25: how room identity is actually obtained, and the bug that hid it for a week

The listener ships `{"name":"users/<id>","type":"HUMAN"}` and nothing else. The lookup that works, under
the same human OAuth credential that renews the subscription, is the read this bridge already used for
history review:

```
GET chat.googleapis.com/v1/spaces/<space>/messages?pageSize=25&fields=messages/name,messages/sender
```

Chat publishes `name` and `email` side by side there. Proven live against the real API, not against a
fake server (`internal/chatevents/senders_live_test.go`):

```
PI_CHAT_REAL_PROBE=1 go test -count=1 -run LiveSenderLookup -v ./internal/chatevents
  users/113070394191408311024 in spaces/AAAA1pNBS1A -> resolved   (one Chat read)
  users/108049318480764095606 in spaces/AAAA1pNBS1A -> not resolved
  users/108049318480764095606 in spaces/qi7VbgAAAAE -> resolved   (a different allowlisted person)
```

`internal/chatevents/senders.go` caches the pairing for a day, and a *miss* gets a five minute cooldown
per (space, id) so an unallowlisted regular cannot cost one outbound call per message. Resolution order
is: a runtime binding learned from a message that carried an email, then `PI_CHAT_ROOM_IDENTITY_SEED`,
then the space-history read. All three fail closed, and `TestHandleWorkspace_AResolvedIdentityIsNotPermission`
pins the boundary Ed set: a resolved email that is not on the allowlist is still refused.

Two things worth remembering about how this stayed broken for a week:

1. **Fixtures promised an email the transport never ships.** `internal/chatmsg/testdata/*.json` all hand
   the sender an `email`, so `go test ./...` was green throughout. The line that finally told the truth
   was the production log's `sender_json`.
2. **`withDefaults` rebuilds Config field by field, and silently dropped the new one.** `Identity` was
   set in `cmd/pi-bot`, unit tested in isolation, and nil by the time the bridge used it - the lookup
   existed and was never called. `TestWithDefaultsCarriesEveryConfigField` now fails if any Config field
   is not exercised with a non-zero value, so the class is caught rather than the instance.

Scope consequence, stated plainly: the lookup reads recent messages in the space the message landed in,
which is *no wider* than the subscription already is - that subscription delivers every message in those
spaces to this process. Only identity fields are read and the text is discarded. It is still a broader
reach than "the group room": a two-human DM (Chat reports `DIRECT_MESSAGE`, and `SpaceInfo.DM()` trusts
`singleUserBotDm` instead, so it is routed like a room) is included, and an allowlisted person in one is
resolvable there.
## 2026-11-26: the same window answers ownership and context, and one read serves all three

The ownership question - "has pi-chat already spoken in this thread?" - was answered by
`chatapi.HasBotMessage`, an **app-credential** read of `spaces/<id>/threads/<t>/messages`. Under the
consumer app that read returns `403 ACCESS_TOKEN_SCOPE_INSUFFICIENT`, and `groupMessageEligible` treated
the error as "not eligible". The consequence was not a wrong verdict, it was no verdict: the message never
reached a model, never got a status bubble, and produced no log line the review tooling could see. The
live case is 2026-11-26T03:25:08Z, `so what's the scoop mr. bot, are you working today or not?`, which the
classifier judges **YES 5/5** with and without context (`eval/chat-gate/eval-context.mjs`, case `cx-09`).
Nothing about the gate was wrong with it; the ingestion path threw it away.

Ownership now comes from the history read above, which already ships `sender.type` and the bot's own
messages: `internal/chatevents/history.go` fetches a bounded window (newest-first, so a 2013 room does
not return 20 ancient messages), keeps the thread's own messages when the window contains any, and
fetches the thread root by name when it does not - `spaces/<s>/messages/<leaf>.<leaf>` is addressable
even though `filter=thread = "..."` is refused as an invalid filter. Three questions, one call, because
the read measured 1.62s against a ~300ms classifier call:

| question | what it reads from the window |
| --- | --- |
| who sent this | `sender.name` + `sender.email` pairs, including the event's bare `users/<id>` |
| is this our thread | any `sender.type == BOT` in it, or the root being ours |
| what did the classifier see | the same messages rendered oldest-first, capped by `PI_CHAT_GATE_CONTEXT_MESSAGES` / `_CHARS` |

An unreadable window is never a drop. Every read site logs and continues: eligibility returns true so the
message still gets judged, and the classifier composes the byte-identical pre-context prompt when there is
no transcript. `TestConversation_UnreadableWindowStillReachesTheClassifier` and
`TestPrompt_NoTranscriptIsTheMeasuredPrompt` pin those two.

What the window did **not** buy is worth writing down because it was the premise: showing the classifier
the room changed no verdict across 10 cases and 3 repeats (`0` regressions, `0` NO-to-YES flips). The
`room-respond` rule for "correcting what pi-chat last said" reads `{summary}`, and seeding `{summary}`
from the window measured 0/5 too. The prompt edit that *would* answer meta-complaints made the room's
own chatter about pi-chat answerable as well, so it was rejected rather than tuned. The window ships for
ingestion correctness and for what Pi sees - pi-chat answering "still no non-mentions then i guess huh"
on 2026-11-26 without ever being shown the 2026-11-23 thread root asking for a fortnightly pay schedule
is the failure mode context removes.

## 2026-11-26T06:09Z: room gating is in enforce

`PI_CHAT_GATE_ROOM_ROOT=enforce`, on Ed's decision and on the evidence in `eval/chat-gate/README.md`,
with the window at 20 messages / 2500 chars (his brief, not the 12/1500 default). Consequences of the
mode, in the order they matter:

- An untagged room message that `room-respond` answers YES to is forwarded to Pi and answered where Chat
  put it - in its own thread normally, at the room root only if Chat did not give it one. *(Superseded
  2026-12-14: an untagged message is now answered at the level it arrived - see the section below.)*
- The mode is consulted at **two** sites in `groupMessageEligible`: new top-level messages, and threads
  pi-chat has never spoken in. Both previously returned `false` under `ignore`, which is why the fix
  mattered more than the flip.
- Everything on the failure paths is unchanged and still fail-open: an unreadable window reaches the
  classifier with no transcript, and a classifier error in enforce answers rather than going silent.
- `dry-run` remains the rollback, and it is the mode to return to if a real room conversation gets an
  answer it should not have. It is one value on one line.

## 2026-11-26T07:00Z: a rollout must not swallow an answer

Ed asked pi-chat for the weather at 06:32Z. Pi did the research and produced the answer. What Chat
showed instead was:

> ⚠️ The bridge stopped while that was running, so it can't report the answer. Open the terminal (or
> message again) to see what Pi produced.

Because at 06:36Z I pinned a new digest, and the watch that was carrying his question was running on
**the Pub/Sub receive context**. Cancelling that context is the first thing shutdown does, so every
in-flight watch died instantly and posted its surrender notice, while the 20-second drain window the
process then waited out was spent doing nothing. The answer landed in the terminal. Nobody in Chat saw
it. My rollout, his question - which is why this is fixed rather than explained.

Two changes, in the order they matter:

1. **Watches run on their own context** (`b.watchCtx`, created in `New`) and `Drain` decides when they
   stop. A rollout now has `PI_CHAT_DRAIN_SECONDS` (default 75s) to finish answering the messages it
   interrupted, and only when that runs out does anything post a notice. It has to stay under
   `terminationGracePeriodSeconds`, or Kubernetes SIGKILLs us mid-drain and the knob is decoration -
   the manifest raises the grace period to 120 in the same commit that ships this.
2. **Turns still owed are written down** (`PI_CHAT_TURN_JOURNAL`, `internal/bridge/journal.go`): the
   prompt id, the gateway turn id, the space, the thread, the reply and status client ids, and the
   Chat message name the glyph is sitting in. On startup `Recover` asks the gateway about each one and
   either delivers the answer into the conversation that asked - replacing that same status message
   rather than adding a notice on top of it - re-attaches to a run still going, or says plainly that Pi
   has no record of it. The record is dropped when the answer is delivered, so a recovery cannot post
   the same reply twice.

The journal holds routing, not text: no Pi output, and a 160-character echo of the question so a log
line can say what was answered. It is bounded at 50 owed turns and expires records after three
answering budgets, because a bridge that cannot deliver should stop rather than recover a backlog of
stale answers into a live conversation.

Storage caveat, stated so nobody mistakes the scope: the volume mounted today is an `emptyDir`, which
dies with the pod. So the journal covers container restarts and crash loops; **rollouts are covered by
the drain**, which is the case that actually bit. Making owed turns survive pod replacement needs a
PVC, and that is a home-ops storage decision rather than something I add on my own.

Every notice the bridge posts now carries `(id <turn-id>)`, because "what happened to that one?" should
be a log lookup and not an archaeology exercise.

## 2026-11-26T08:25Z: an answer is not the same thing as a settled turn

Ed's observation, which is exactly right: *"the message was completely written, but then you spent
minutes compacting, and it wasn't until compaction stopped that you sent it."*

The gateway only marked a turn `settled` on pi's `agent_settled`, and pi documents that as the final
signal precisely because a lot can happen between the last assistant message and it - auto-compaction,
final-attempt overflow recovery, queued follow-up. For a TUI that is correct behaviour. For a chat bridge
it is a human watching `👀` for minutes over an answer that already exists, because on this session
compaction is expensive: the pi-bot context has been running all day and every turn ends by summarising
tens of thousands of tokens before settling.

So the bridge now treats two moments as two different things:

- **`agent_end`** (gateway records `endedAt`) - the run is over and its final message is written. If there
  is prose, deliver it. This is the answer shipping.
- **`agent_settled`** - pi has stopped continuing. The watch keeps polling to here, and if the settled
  text differs from what went out, it posts `✏️ *(corrected)* ...`.

The correction is a new message rather than an edit: someone may already have read the first version, and
a silently rewritten answer is how a bot loses trust. It is also why the watch does not stop at delivery -
it has to know what pi finally said. An ended run with **no** prose (`AnswerRejected`, or an empty final
message) is not delivered early, because that placeholder is a settling-time message and a retry may still
produce the real answer.

Both notices the bridge can post after the question is already answered are now suppressed - the drain
notice and the `⌛️ still working` notice check `posted != ""` first. Once a person has their answer, the
bridge has nothing useful left to say in that thread.

Deployment note, so the split is not a surprise: this file ships in two halves. The bridge half activates
with the pinned digest. The gateway half (`gateway/index.ts`, the `endedAt` mark) only runs inside the
*pi session*, which loads pi-bot from `/root/.pi/agent/git/github.com/initialed85/pi-bot`, so it needs a
package checkout update plus a Pi reload - and a reload drops the in-memory turn records, so it is done
when the room is quiet, never mid-answer.

## 2026-11-26T08:44Z: the turn marker, and why it is `⟦pi-chat …⟧`

Ed pointed at a posted notice - "The bridge is restarting while that was running… (id cd8996c5)" - and
asked the right question: anything the bridge prints into a room comes back through the conversation
window on the next message, and a model repeats what it can see. So the id needed a form that is
unmistakable to the bridge and untypeable by a person.

The marker is now `⟦pi-chat cd8996c5⟧` and it goes at the **start** of a notice. ⟦ (U+27E6) and ⟧
(U+27E7) render fine in Chat, appear in no prose, and are matched by exactly one regex in
`internal/chatid`, which is the only package that knows the format:

- `Mark(turnID, text)` - what the bridge posts, including the `✏️ (corrected)` message.
- `Strip(text)` - removes markers. Applied in `chatevents.writeLine`, which is where the window lines are
  rendered, so neither the classifier transcript nor Pi's prompt can ever contain one. The notice text
  itself stays: a person quoting "that bridge-restarting one" needs the words, not the token.
- `Refs(text)` - the ids a message points at, read BEFORE stripping.

"Honoured" means the bridge resolves those ids rather than forwarding them. `Bridge.turnReferenceNote`
looks each fragment up in the turn journal - owed records, then a 32-deep ring of recently answered ones -
and tells Pi what that turn was asked and by whom, so "what happened to that one?" has an answer. A
fragment older than the journal is stated as unknown instead of left as a mystery string.

Matching is deliberately narrow: only lowercase `pi-chat` inside the brackets is a marker, only 4-40 hex
characters. A hand-typed `⟦PI-CHAT ABCDEF01⟧` is a person's words and is left alone, because a strip rule
that deletes typed text is worse than one that misses a lookalike. The gateway keeps a second strip in
`cleanTurnTokens` for prompts that arrive with a marker still in them, and records the fragments on the
turn (`refs`) so `/status` can show which earlier turn a message was about - resolution stays bridge-side
because that is where the journal is.

## 2026-11-26T09:52Z: verdicts on the volume, because stdout dies with the pod

I reported room-gate evidence to Ed that turned out to be unsupportable: the pod I quoted from had been
replaced, its log destroyed, and there is nothing to query afterwards. Ed's answer to the fix I proposed
("ship the bridge's stdout somewhere") was a flat no — *"i don't wanna ship logs anywhere man, i just want
you to use persistent storage for your cross-pod-rollout state file"* — which is the same call he made for
the turn journal, and the right one: the state file already lives on `pi-bot-bridge-state`.

So the evidence goes on that volume too. `internal/bridge/decisions.go` appends one JSON line per
reply-gate judgement to `/var/lib/pi-bot/gate-decisions.jsonl`, rotating to `.1` at 1 MiB, best-effort and
warn-once: a full or read-only disk must not cost anybody their answer.

The line carries the verdict and the measurement — `ts, flow, action, mode, space, thread, prompt id,
context_chars, latency_ms, thread_has_bot` — and **no participant text**. That boundary is deliberate:
printing a judged message to a terminal Ed owns is one thing, accumulating other people's sentences on a
volume is another, and the question a review actually asks ("did it suppress this, would it again, how
long did it take") is answerable without them.

`gate-logs.mjs` now merges that file with whatever the current pod's log still holds, log rows winning
where the same decision appears in both because they carry the prompt text. A rollout-boundary review can
therefore say what the gate did across a deploy instead of starting from the moment the new pod woke up.

## 2026-12-14T03:35Z: untagged replies go back at the level they arrived

Ed's routing rule, restated for the bridge: **@-mention → answered in a thread; untagged → answered at
the level the message arrived** (in a thread → that thread; at the room root → the room root). The first
half already held: a mention bypasses the gate and keeps `ev.Thread`, which for a root message is the
synthetic per-message thread Chat derives from the `<id>.<id>` name. The second half did not: `finish()`
gives *every* room message a synthetic thread, so "answer where Chat put it" meant an untagged root
message's answer was buried in a thread nobody would open, while the room root - where the message was -
stayed silent.

The fix keys on `isTopLevel(ev)`, not on the flow. `room-respond` judges two different questions - a new
root message *and* an intrusion into a thread pi-chat has never spoken in - and only the first may move
to the root; an intruder answered at the room root would be shouting into a conversation it is not part
of. The forward branch therefore clears the thread only when `isTopLevel` says the message arrived at
the root.

Two consequences worth stating:

- The Pi-failure notice (`⚠️ Couldn't reach Pi`) now travels with the routed thread, so an error never
  lands somewhere different from where the answer would have. `Bridge.reply` takes the thread as a
  parameter; the slash-command path passes `ev.Thread` and is byte-for-byte unchanged.
- Suppressed verdicts keep `ev.Thread` untouched - the route is irrelevant when nothing is posted, and
  the decisions log still records the thread the message arrived in.

Pinned by `TestReplyGate_RoutingMirrorsArrivalLevel` (mention → thread; pi-chat-thread continuation →
same thread; stranger-thread intrusion → same thread), the updated
`TestRoomRootGateAnswersAtTheRoomRootAndStaysSilentOnNo`, and end-to-end
`TestHandleWorkspace_RoomAnswerGoesToTheRoomRoot` against the real `workspace_room_untagged.json`
fixture. This supersedes the routing bullet in the 2026-11-26T06:09Z section above.
