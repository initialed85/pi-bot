# publish-policy replay

Replays a Pi session transcript through the `chat_post` publish gate and prints what would have reached the
phone. The rules live in `gateway/publish-policy.ts`; this is how they are checked against real posts instead
of argued about.

```bash
node --experimental-strip-types eval/publish-policy/replay.mjs [session.jsonl] \
  [--since=24h|--since=<ISO>] [--until=<ISO>] [--figures=hold|figures-only|off] [--corrections=thread|legacy] \
  [--correction-refusals=<n>] [--hold-ms=<n>] [--release-max=<n>] [--dedupe-ms=0] [--csv]
```

With no path it takes the newest file under `/root/.pi/agent/sessions`. The transcript carries everything the
live gateway sees - the origin of each run (Pi's `customType`, or the bridge's `[pi-chat:…]` marker), each tool
call with its arguments, each tool result, and each `chat_post` with the arguments it was given - so the gate
runs on the same input and calls the same functions, not a copy of them. It replays agent-initiated posts only,
not replies the bridge sent.

`--since` and `--until` both take an ISO timestamp or a duration. A documented number must name a closed
window: quote one from this directory with a sliding `--since` and it drifts an hour every hour.

## The pinned baseline (2026-11-29T20:53Z -> 2026-11-30T12:51Z)

This is the window the claims came from, and it is fixed so the first fleet-wide window after the roll pairs
against a row that cannot move:

```bash
node --experimental-strip-types eval/publish-policy/replay.mjs \
  --since=2026-11-29T20:53:00Z --until=2026-11-30T12:51:00Z
```

36 `chat_post` calls in 15h58m on this session's own transcript (80 turns: peer 43, pulse 24, human 12, schedule 1). The
same `--since` with **no** `--until` is an open window and keeps moving: as of `03:07Z` on 2026-12-01 it read 106 turns
(peer 50, pulse 24, human 27, schedule 1, pane 1, unknown 3) and 40 posts, 13 of which reached the phone. Quote that one
with its end time or not at all.

With no transcript path and no `$PI_SESSION_FILE`, replay uses the **busiest** session rather than the newest file, and an
empty window exits 1 with `no turns in window: <file>`. Both changed on 2026-12-01: a `pi --mode json` probe from another
agent had landed in `~/.pi/agent/sessions/`, the newest-file rule picked it, the pinned window found no turns in it, and the
report header died on `RangeError: Invalid time value` - which is also what a subagent child reported to a teammate, so the
bug was real before it was fixed.

| setting | reached the phone | sent at once | released later | expired | held at close | refused | duplicate |
|---|---|---|---|---|---|---|---|
| gate off (`--figures=off --corrections=legacy --dedupe-ms=0 --correction-refusals=0`) | 36 | 36 | 0 | 0 | 0 | 0 | 0 |
| `--corrections=legacy` (no handle demanded) | 20 | 10 | 10 | 11 | 5 | 0 | 0 |
| defaults (`hold`, `thread`, 300 s, refusal cap 2) | **10** | 6 | 4 | 4 | 1 | **21** | 0 |
| defaults but a 24 h hold lifetime (`--hold-ms=86400000`) | 12 | 6 | 6 | **0** | 3 | 21 | 0 |

The last two rows are the hold's own story, and they are why the lifetime is per origin (90 min peer/pulse/resume,
6 h schedule, 24 h human) instead of a day for everything: the only thing that releases a hold is a human turn, and this
window had 12 human turns in 80. With a day-long hold, **6 posts arrive after the fact and none are ever dropped** - "before Ed decides on warming" reaching the phone after the decision is the behaviour the gate
exists to remove, deferred by 24 hours. With a 90-minute lifetime, 4 of those claims die as stale and 4 arrive
while they are still news. The largest release one human turn produced here was 2, so the cap of 3 was not
needed *in this window*; it is there because 9 held posts flushing at once is the burst this gate was built to
prevent, arriving by the back door.

Blocked by origin under the defaults: pulse 12/17, peer 14/18, **human 0/1**. No post is dropped - `refused`
means the tool call came back with the rule and the handles it needs, `held` means it waits for a human turn.

Where the claims in the 2026-11-30 audit land against this:

- **Reason is self-reported and wrong.** Every post passed a `reason` string; 8 said the literal `manual`, and
  7 of those ran on a peer- or pulse-started turn. `classifyOrigin` now decides from `turnOrigin` /
  `customType` / the bridge marker, and prose where an enum belongs is rejected at the schema.
- **Corrections never named what they corrected: 21 of 36.** They opened with correction wording a median of
  minutes after the claim they unsaid and passed no `corrects:`, so the thread routing never fired once. It is
  now refused until a target is named, twice per run and then allowed with a note - the cap is per turn, not
  per session, because a session-wide cap goes quiet after two posts, which is exactly how the optional
  argument stayed unused. What is *still* never guessed from prose is which post a correction fixes: the
  wording only demands that the model say.
- **Dedupe: 0 in this window, by design.** No two bodies were byte-identical. The 21:38Z / 21:39Z pair the
  audit calls a duplicate differs by three word edits ("Two more"->"Two", "all 4"->"all four"). Similarity
  matching was rejected: it would block a reword that is getting closer to the truth, and `corrects:` plus
  thread routing is what keeps the phone showing one thread.
- **581.** The 10:03Z post that published it is *still sent* by the gate: 581 did appear in a live tool output
  that turn, so it was sourced; what was wrong was the interpretation (the number counted this session's own
  prose, not `cache_warm` events). The gate cannot tell a measured figure was read wrongly - that is what
  `AGENTS.md`'s measurement contract is for, and it is the boundary worth keeping explicit.

## Reproducing the audit's own row

The 36 sends / 32 distinct / 23-corrections figure the audit reports is counted over a *different* set (all
sessions in the window, including the bridge's replies) and is not this table's input. When a Sunday fleet
number is quoted, say which store counted it.
