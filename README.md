# Google Chat → Pi bridge

`pi-bot` bridges Google Chat messages to one long-lived Pi session: send a DM to the bot, or
mention it in a space. The Pi session stays fully usable in the terminal — Chat is a second pair of
hands on the same brain, not a separate bot with its own context.

The bridge and gateway extension are built and unit-tested. Deployment is intentionally environment-
specific: provide credentials and allowlists through your platform's secret manager rather than
committing them to this repository.

## How a message travels

```
Google Chat app (pi-chat)
      → Pub/Sub topic pi-chat-events → subscription pi-chat-events-sub
      → cmd/pi-bot            (Go, this repo)
      → gateway/index.ts              (Pi extension, loaded into the Pi session)
      → the live Pi session that is also sitting in a Tmux/TUI pane
```

The bridge never answers inline: a Chat interaction must be answered fast, while a real Pi run takes
minutes. So it acks the Pub/Sub message immediately, then watches the turn in the background.

What you see in Chat, and why it looks like that:

1. A status message appears in the source thread within about a second: 👀 the moment the bridge takes
   your message, 🤔 once Pi is actually running.
2. That same message is then rewritten into the model's answer (`PI_CHAT_STATUS_MODE=patch`, the
   default), so one bubble carries 👀 → 🤔 → answer and nothing is deleted. `=bubble` posts the answer
   separately and deletes the status message; `=none` posts no status at all.
3. Failures are never silent: the status message is left holding ❌ with the reason (⏹ for `/stop`,
   ⚠️ for lost contact with Pi).
4. Progress detail — partial output, tool names, step counts, timings, tok/s, model names — is *not*
   rendered into Chat. It goes to the bridge log and the terminal.
5. Answers past 30,000 characters continue as follow-up messages in the same thread, each with its own
   deterministic `client-` id (`PI_CHAT_STATUS_MODE` aside, Chat caps text at 32,000 characters,
   measured).

Chat's real reactions are not available to us: `spaces.messages.reactions.create` refuses app
(service-account) authentication outright, and a reaction made with a user's OAuth token would read as
*that user* reacting rather than the bot. Hence the status message instead of 👀/👍/❌ on yours.

Dedupe is belt-and-braces: Pub/Sub is at-least-once, so every prompt is keyed off the Chat message
name, and replies carry deterministic `client-` message ids that Google refuses to create twice. A
redelivery cannot fork a second answer or a second status bubble.

## Commands

Bridge commands (handled by the bridge, never reaching the model): `/help`, `/status`, `/commands`,
`/steer <text>`, `/queue <text>`, `/stop`. Anything else that looks like a slash command is passed to
Pi (`/compact`, `/model <id>`, `/thinking <level>`, `/name <text>`, …), so commands defined by
extensions in the session work without the bridge knowing about them.

Slash commands arrive as plain text with `argumentText` set — this app runs in Workspace add-on mode on
a personal Gmail, and such apps never receive `appCommandPayload`.

Images work: attach them and the bridge downloads them via
`chat.spaces.messages.attachments.get` + `v1/media/{base64 resourceName}?alt=media`, then hands them to
Pi as attachments.

Posting images back is not a native app capability: the Chat API's `media.upload` is user-auth only,
so the app credential cannot send attachments. The impersonated path in `internal/chatapi/upload.go`
(domain-wide delegation as a user) is the only route, and it needs a GCP console grant - the service
account configured to impersonate the target user - that is not a code change. Until that grant
exists, an upload fails with 403. `NewImpersonated` builds that client, `UploadAttachment` uploads
bytes, and `PostWithAttachment` posts text with the returned reference.

## Running the bridge

```bash
go build -o pi-bot-bridge ./cmd/pi-bot

PI_CHAT_GATEWAY_URL=http://127.0.0.1:8090   PI_CHAT_GATEWAY_TOKEN=… \
PI_CHAT_KEY_FILE=___secret/pi-chat-bot.json \
PI_CHAT_PROJECT=YOUR_GCP_PROJECT             PI_CHAT_SUBSCRIPTION=YOUR_SUBSCRIPTION \
PI_CHAT_ALLOWLIST=allowed-user@example.com \
./pi-bot-bridge
```

The Pi session must load the gateway extension with the same token:

```bash
pi --mode rpc -e ./gateway/index.ts        # PI_CHAT_GATEWAY_TOKEN must be set, or the ext stays inert
```

Never commit service-account JSON, gateway tokens, Pub/Sub credentials, or production Chat payloads.
Use environment variables, mounted secrets, and sanitized fixtures instead.

`/healthz` and `/readyz` are served on `PI_CHAT_HTTP_ADDR` (default `:8091`); `readyz` reports the
gateway's state so a restart can tell whether Pi is reachable and busy. Full environment list:
`go doc ./cmd/pi-bot`, or the header of `cmd/pi-bot/main.go`.

`PI_CHAT_ALLOWLIST` is closed by default — an empty allowlist denies everyone, and an unmentioned
message in a shared room is ignored. A bot that answers strangers tells them the door is here.

## Optional reply gate

The bridge includes an optional small-model reply gate for untagged messages. It is **off by
default** because the classifier is a dev-only dependency that can be slow while cold. Set dry-run
explicitly to call the OpenAI-compatible classifier, log one structured `reply gate` decision per
gated message, and preserve the existing Chat behaviour. It never gates `@pi-chat` messages.

`PI_CHAT_REPLY_GATE_URL` is a **base** URL: the client posts to `<base>/v1/chat/completions`,
so give it a host and port without `/v1`. A pasted OpenAI-style `.../v1` is stripped (see
`New()`), because leaving it in makes the gate 404 and fail open on every message. In-cluster
`<svc>.<ns>.svc.cluster.local:9999` is about 5-10x cheaper than the Traefik hostname on the
same model: median 286 ms through the proxy against 53-117 ms measured direct.

```bash
PI_CHAT_REPLY_GATE_MODE=dry-run       # off | dry-run | enforce (application default: off)
PI_CHAT_REPLY_GATE_URL=http://sentiment-analyzer.sentiment-analyzer.svc.cluster.local:9999
PI_CHAT_REPLY_GATE_MODEL=unsloth/gemma-4-E4B-it-GGUF:IQ4_XS
PI_CHAT_REPLY_GATE_TIMEOUT_SECONDS=3            # deadline for the first attempt
PI_CHAT_REPLY_GATE_ATTEMPT_MS=3000,6000,12000   # every attempt; unset means double the previous one
PI_CHAT_GATE_ROOM_ROOT=ignore      # ignore | dry-run | classify: what an untagged new room message gets
PI_CHAT_SILENT_SPACES=             # comma-separated spaces the bot stays out of: nothing forwarded, nothing posted
PI_CHAT_RELAY_MODE=strict          # strict | off: whether a run's final block may be posted to Chat at all
PI_CHAT_GATE_KEEPALIVE_MINUTES=5   # re-warm the endpoint this often; "off" warms at boot only
PI_CHAT_GATE_CONTEXT_MESSAGES=12   # how many messages of the room to show the classifier
PI_CHAT_GATE_CONTEXT_CHARS=1500    # and the character budget that caps it
```

The keep-alive exists because of a measurement, not a hunch. On the shipped endpoint, a room decision
that arrived after ~70 minutes of silence cost **17982ms**, while the same prompt after ~11 minutes of
silence cost **203-394ms**: the server drops the model when nobody is talking, and without a heartbeat
the next person's message pays for the reload inside the answering path, in front of a retry budget that
is deliberately short. `Warm()` skips once it has succeeded, which is exactly why it cannot serve as the
heartbeat; `KeepWarm()` clears that claim and asks again.

In `enforce` mode, direct messages are answered at the level they arrived - a top-level 1:1 message is
answered at the DM root rather than buried in Chat's synthetic per-message thread, while a reply inside a
real DM thread keeps that thread - and untagged messages
inside a group thread can be suppressed. An untagged group top-level message is ignored before any
model call unless `PI_CHAT_GATE_ROOM_ROOT` says otherwise: `classify` (synonym: `enforce`) sends it to the
separate `room-respond` classifier, which answers at the level the message arrived - a room root stays a
root-level post, a message inside a thread stays in that thread - and only when it judges the message is
something pi-chat is being asked about. `dry-run` consults the same
classifier and logs the verdict without ever posting, so a room can be trialled without the trial itself
becoming the noise.

That room switch is deliberately separate from `PI_CHAT_REPLY_GATE_MODE`, and the reason is a trap that was
in the original design: there used to be one gate mode, so trialling a room meant setting the whole bridge
to `dry-run`, and `dry-run` never suppresses anything. Group-thread messages the gate had been silencing
would have started being answered for the length of the trial, i.e. reviewing the feature would have
changed the behaviour people were already relying on. `PI_CHAT_REPLY_GATE_MODE=enforce` plus
`PI_CHAT_GATE_ROOM_ROOT=dry-run` is the shape that measures a room while every flow that already gates
keeps gating. `TestRoomDryRunDoesNotDowngradeFlowsThatAlreadyGate` is the test for that.
An untagged group thread is eligible only if it already contains an @pi-chat mention.

Two switches decide whether the bot speaks at all, and both exist because of the same afternoon
(2026-12-01, `spaces/qi7VbgAAAAE`):

- `PI_CHAT_RELAY_MODE=strict` (default) relays a run's final block only into a space whose person the run
  actually served. Concretely: a run started by a peer wake, an ambient pulse, a schedule or an auto-resume
  never posts into a room, and a run a person started that a wake then rode (`mixed`) posts into that person's
  direct message and stays quiet in the room, where one final block cannot answer two audiences. A direct
  message is the exception on purpose: if your own message is in the run, your answer arrives even when the
  run also carried machine work, because a DM has one reader and the alternative is silence plus a glyph that
  blames a teammate - measured the same morning at 09:38:41Z, 697 characters dropped with `dm=true
  personAsked=true`. `off` restores the behaviour that put 601 characters of teammate-facing closure prose in
  front of three people at 03:53:58Z. The gateway supplies `origin` and `mixed` on every turn for this; see
  `gateway/relay-origin.integration.test.ts`. `origin` is anchored on who *started* the run: an informational
  injection (`pi-team-room-checkpoint`, `turn-stats`) carries a guessed `turnOrigin` and is refused as a
  re-classification.
- `PI_CHAT_SILENT_SPACES` mutes whole spaces, per space, which is what Ed asked for afterwards: "reconfigure
  yourself or make a code change such that you stay out of this channel for now". A muted space is decided at
  ingress: no gate call, no context read, no thread marking, no prompt, no status glyph, no answer, and no
  `chat_post` even if the space is also in `PI_CHAT_OUTBOUND_SPACES`. An @mention does not unlock it - answering
  a mention in a room the bot was told to leave is still speaking in that room. The DM and every other space
  keep working, which is the difference between this and the blunt switches above it.

When `PI_CHAT_USER_LISTENER=on` and the OAuth credential is mounted, every room decision is made with the
conversation in front of it: the bridge reads a bounded window of the space (newest-first from the API,
rendered oldest-first, the thread root included even when it is days older than the message) and hands
the same window to the classifier and to Pi. One read serves three questions - what was said, who said it,
and whether pi-chat has spoken in this thread - because that read measured 1.6s against a ~300ms model
call, and three of them would be slower than the answer. `TestConversation_OwnershipComesFromTheWindow`
asserts the single read.

Measured on 2026-11-26 (`eval/chat-gate/eval-context.mjs`, 10 cases x 3 repeats): showing the window
costs no verdict - every case answered the same with and without it - and no case flipped NO to YES.
The room prompt routes "correcting what pi-chat said" through `{summary}` rather than through the block,
and seeding `{summary}` from the window did not move it either. The window ships for what it does fix:
the 403 ownership read that was dropping messages unseen, identity for people who have never tagged the
app, and Pi answering a mention without having been shown the thread it was asked about.
If the classifier cannot decide - transport failure, timeout after every attempt, or an answer that is
not an exact token - a 1:1 message still gets the default route (it is addressed by construction): the DM
root when the message arrived top-level, its thread otherwise
and a shared-thread message is left unanswered. A mention never reaches the gate, so tagging is always
the way to force an answer. Do not enable `enforce` until dry-run logs have been reviewed.
The prompts are embedded under `internal/chatgate/prompts/` and are intentionally kept identical to
the evaluated prompts in the companion `pi-bot` package. `go test ./...` fetches the upstream prompt
files and fails on drift, forcing a re-vendor and fresh eval; set `PI_CHAT_GATE_PROMPT_DRIFT_WARN=1`
only for an intentionally offline CI run.

One caveat governs all of the above: with the **app** credential, untagged room messages do not arrive
as push events at all - only DMs and @-mentions do (measured, see `eval/chat-gate/README.md`). Room
gating only has something to gate once the user-authorised room listener below is delivering.

## Room listener (the user-authorised ingestion path)

The Chat app credential hears mentions and its own DMs, and nothing else. A Workspace Events
subscription authorised by a human OAuth token hears every message in every room that human belongs
to, which is the only way untagged room traffic exists for us. Enabling it is a privacy decision, not
just a deployment one: `spaces/-` sees rooms containing other people.

```bash
PI_CHAT_USER_LISTENER=off              # off | on (default off)
PI_CHAT_USER_TOPIC=pi-chat-user-events
PI_CHAT_USER_SUBSCRIPTION=pi-chat-user-events-sub
PI_CHAT_USER_RENEW=on                  # on | off (default on whenever the listener is on)
PI_CHAT_USER_RENEW_MINUTES=180         # subscriptions live ~4h (measured twice)
PI_CHAT_USER_OAUTH_CLIENT_FILE=/etc/pi-chat-user-oauth/client_id
PI_CHAT_USER_OAUTH_SECRET_FILE=/etc/pi-chat-user-oauth/client_secret
PI_CHAT_USER_OAUTH_TOKEN_FILE=/etc/pi-chat-user-oauth/refresh_token
PI_CHAT_ROOM_IDENTITY_SEED=            # comma separated "users/<id>=someone@example.com" (default empty)
```

The credential is read from files, never from env vars: a secret in an env var shows up in
`kubectl describe pod`, in a crashed subprocess dump and in a stray `set -x`. Both file shapes work -
one installed-client JSON file, or three plain files from a `--from-literal` Secret - and the reader
decides which by content.

A room event ships a sender as `{"name":"users/<id>","type":"HUMAN"}` and nothing else (measured on the
deployed listener, and logged verbatim as `sender_json` when a message cannot be attributed). The allowlist
works on emails, so `internal/chatevents/senders.go` resolves id to email by reading the recent messages
of the space the message landed in - the one Chat read that publishes `name` and `email` together, under
the same human credential that renews the subscription. Positives cache for a day; a miss gets a five
minute cooldown per (space, id) so an unallowlisted regular cannot cost an API call per message. A seed
is applied first, so a pod that has just been rolled can answer a room before it has read anything.
Verify against the real API with `PI_CHAT_REAL_PROBE=1 go test -count=1 -run LiveSenderLookup -v ./internal/chatevents`.

What the listener does with a message is deliberately narrow, in this order:

1. **Loop guard.** Google delivers pi-chat's own replies as events with `sender.type = BOT`. Answering
   those is a conversation the bot has with itself in front of other people.
2. **Ownership.** Mentions and 1:1 DMs are left to the app path, which already receives them with the
   envelope identity a slash command needs. That decision runs *before* the dedupe mark, otherwise the
   listener copy consumes the key and the app copy is dropped as a duplicate - a tagged message going
   unanswered is the failure mode, and it is tested.
3. **Dedupe** on `message.name`, identical on both paths.
4. **`onMessage`**, the same entry point the app path uses, so the allowlist, room eligibility and the
   reply gate are not reimplemented here and cannot drift into a second, looser policy.

The subscription expires on a timer and the API refuses to list subscriptions, so the renewer discovers
the live name from the `409` error metadata and logs a new `expireTime` on every renewal. Renewal
failure logs at ERROR with the next attempt scheduled; a listener that has gone deaf is never silent.

`internal/bridge/room-ingestion.md` is the operational brief: measured constraints, the payload
contract, the mask that is not actually validated, and what is still unknown.

### Reviewing the gate before it speaks

```bash
go build -o /tmp/pi-chat-audit ./cmd/pi-chat-audit
PI_CHAT_AUDIT_RUN_SECONDS=300s /tmp/pi-chat-audit
```

`cmd/pi-chat-audit` replays the user-events backlog through the real decision path - the real
`HandleWorkspace`, the real classifier, the same allowlist and space lookup - and prints what the gate
would have decided. It cannot post: its Chat implementation returns errors for Post, Update and Delete,
and its gateway refuses to ask Pi. It reads with the same user OAuth credential that authorises the
subscription, and it acknowledges what it reviews, so run it deliberately.

## Speaking first (agent-initiated posts)

Everything above is reactive: a message arrives, pi-chat answers it. Three situations need the opposite,
and none of them have a Chat message to hang a reply on:

- **auto-resume after a pod restart** - somebody's work was interrupted mid-answer and the session woke
  up with an owed turn it can now finish;
- **a scheduled wake-up** - a `schedule_jobs` prompt fires and the thing it has to say belongs in a room,
  not in the pane;
- **a peer hand-off** - `pi-team-room` draws this session into action and the person who asked is reading
  Google Chat, not the tmux.

So Pi has a `chat_post` tool. It does not talk to Google: it queues the text in the session's own gateway,
and the bridge - the only holder of the Chat credential, the only writer - drains that queue on a short
timer. There is no second path to Chat to keep honest, which is why the outbound request enters through
the gateway and leaves through the bridge.

```bash
PI_CHAT_OUTBOUND_SPACES=           # comma separated "spaces/AAA…" pi-chat may post into unprompted (default: none)
PI_CHAT_OUTBOUND_PER_HOUR=12       # cap across all spaces; -1 removes it
PI_CHAT_OUTBOUND_MAX_CHARS=4000    # per post, well under Chat's own 32k
PI_CHAT_OUTBOUND_POLL_MS=1500      # how often the bridge drains the outbox

# The publish gate, applied in the gateway before an entry is ever offered to the bridge.
PI_CHAT_PEER_FIGURES=hold          # hold | figures-only | off - the rule for a peer- or pulse-origin post
PI_CHAT_CORRECTIONS=thread         # thread | legacy - whether a correction must name what it corrects
PI_CHAT_DEDUPE_MS=300000           # identical body inside this window collapses; 0 turns it off
PI_CHAT_HOLD_TTL_MS=0              # override every hold lifetime with one number (0 = use the per-origin default)
PI_CHAT_HOLD_MS_PULSE=5400000      # per-origin override; also _PEER _RESUME _SCHEDULE _HUMAN
PI_CHAT_RELEASE_MAX=3              # held posts one human turn may release, oldest first
PI_CHAT_GATEWAY_LOG=1              # write each gate decision to stderr (the outbox record is the durable one)
```

What the gateway decides before it queues, and why, is in `gateway/publish-policy.ts`. `chat_post` no longer
accepts the model's account of why it is speaking: `reason` is one of `human|schedule|peer|correction`,
resolved from the origin of the running turn - the bridge's turn token for a human, Pi's `customType` for a
peer wake (`pi-team-room-wake`), an ambient pulse (`pi-team-room-pulse`), a scheduled run (`schedule-run`) or an
auto-resume (`auto-resume-prompt`); pi-team-room v0.3.0's own `turnOrigin` label is preferred when a pod is on
it. Three rules then apply:

- **A figure has to have been measured.** A peer- or pulse-origin post is **held** - not refused, not lost -
  unless every number in it came from a tool call in that same turn whose input was a live store rather than
  the agent's own transcript or its source.
- **A correction has to name what it corrects.** `corrects:` takes an outbox id, a Chat message name or a
  thread, and the post is routed there instead of opening as a second root assertion. Correction wording from a
  machine turn with no target is refused - twice per run, then allowed with a note - because an optional
  argument that 21 of 36 posts never supplied is not a mechanism. Every successful post returns both handles
  `corrects:` takes, which is also what makes a correction possible after a compaction: the outbox is session
  memory, so after a restart a `spaces/…/messages/…` or a thread still resolves and an outbox id does not.
- **A hold has the lifetime of the claim it is waiting for.** 90 minutes for peer/pulse/resume, 6 hours for a
  scheduled finding, a day for a figure a person asked for; a human turn releases the oldest 3 and the rest
  keep their own deadline. The only thing that releases a hold is a human turn, and the baseline window had 13
  of 106, so a day-long hold turns "before Ed decides on warming" into a stale post delivered after the
  decision. `/chat-outbox` prints the clock on every hold and marks the ones that ran out `expired`, with the
  lifetime and the origin in the sentence.

`eval/publish-policy/replay.mjs` re-decides a transcript under these rules, calling the same functions rather
than a copy of them. On the pinned baseline window (2026-11-29T20:53Z -> 2026-11-30T12:51Z, 36 posts, 106
turns): 10 reach the phone (6 at once, 4 released from a hold by a later human turn), 4 expire as stale, 21 are
refused for correction wording with no target, 1 is still held when the window closes, 0 are duplicates, and no
human-origin post is blocked. With the knobs set to the old behaviour all 36 go out, so every block is
attributable to a rule above.

The grant is per space and deliberately separate from the reply gate: being allowed to answer in a room
is not being allowed to speak first in one. With `PI_CHAT_OUTBOUND_SPACES` empty the drain loop never
starts, every request is refused, and a bridge deployed without the grant is provably incapable of
initiating a post. An ungranted space is acked as a *permanent* failure, so it does not quietly retry five
times; a Chat API error is transient and does.

What the bridge does to each post before Chat sees it:

1. length check, then the sliding one-hour window;
2. a deterministic `ClientID` from the outbox entry id, so a post whose ack was lost - the usual outcome
   when a rollout lands between "sent" and "recorded" - is refused by Chat as a duplicate instead of
   appearing twice in front of people;
3. a `⟦pi-chat <id>⟧` turn marker at the start, which makes the notice quotable: reply to it and the
   bridge resolves which question it was about rather than guessing from an empty thread. Only our own
   words are filed for that recall, and it is filed in the in-memory ring, never as an owed turn - a post
   nobody asked for must not come back as a recovery prompt after a restart.

The tool reports `delivered` only when the bridge's ack says Chat took it; otherwise it says `queued`,
which is the difference between a message that exists and an intention.

## Layout

```
cmd/pi-bot/   main: config, Pub/Sub consumer, health endpoints, graceful drain
cmd/pi-chat-audit/    offline room-gate review: replays the backlog, decides without speaking
internal/chatmsg/     event parsing (add-on shape, flat shape, Workspace Events CloudEvents), fixtures in testdata/
internal/chatapi/     Chat API client: post, patch, get, delete, media download, space type
internal/chatevents/  Workspace Events subscription renewal and the user OAuth credential
internal/gateway/     HTTP client for the Pi gateway
internal/bridge/      allowlist, dedupe, commands, images, turn watching, chunking, room listener
gateway/index.ts      Pi extension: in-process HTTP control of the live session
```

## Tests

```bash
go test ./...
```

The bridge tests drive the real event fixtures with faked Chat and gateway clients; the gateway
extension is exercised against a live `pi --mode rpc` session.
