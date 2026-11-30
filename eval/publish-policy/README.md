# publish-policy replay

Replays a Pi session transcript through the `chat_post` publish gate and prints what would have reached the
phone. The rules live in `gateway/publish-policy.ts`; this is how they are checked against real posts instead
of argued about.

```bash
node --experimental-strip-types eval/publish-policy/replay.mjs [session.jsonl] \
  [--since=24h] [--until=<ISO>] [--figures=hold|figures-only|off] [--corrections=thread|legacy] \
  [--dedupe-ms=0] [--csv]
```

With no path it takes the newest file under `/root/.pi/agent/sessions`. The transcript carries everything the
live gateway sees - the origin of each run (Pi's `customType`, or the bridge's `[pi-chat:…]` marker), each tool
call with its arguments, each tool result, and each `chat_post` with the arguments it was given - so the gate
runs on the same input and calls the same functions, not a copy of them. It replays agent-initiated posts only,
not replies the bridge sent. `--until` pins the right edge: quote a number from this directory without it and
the window slides an hour every hour.

## The window that motivated it

```bash
node --experimental-strip-types eval/publish-policy/replay.mjs --since=24h --until=2026-11-30T13:40:00Z
```

This session's own transcript, 2026-11-29T13:47Z -> 2026-11-30T13:37Z, 106 turns (peer 54, pulse 36, human 13,
schedule 2, pane 1) and 37 `chat_post` calls:

| setting | sent | held | refused | duplicate |
|---|---|---|---|---|
| gate off (`--figures=off --corrections=legacy --dedupe-ms=0`) | 37 | 0 | 0 | 0 |
| `--figures=figures-only` | 10 | 27 | 0 | 0 |
| defaults (`hold`, `thread`, 300 s) | 10 | 27 | 0 | 0 |

Held by origin: pulse 12/18, peer 15/18, human 0/1. Every post that was held was a machine-origin post carrying
at least one figure that turn had not measured from a live store; the single human-origin post went through.

Where the claims in the 2026-11-30 audit land against this:

- **Reason is self-reported and wrong.** All 37 posts passed a `reason` string. 8 passed the literal `manual`;
  7 of those were peer- or pulse-origin turns and are now resolved to `peer`, 1 was a real human turn. The other
  29 passed a sentence of prose where an enum belongs, which the schema now rejects at the boundary.
- **Corrections open new threads.** 22 of 37 read like a correction (`looksLikeCorrection`), each one a median
  8 minutes after the post immediately before it, and none passed `corrects:`. They are hinted at, not blocked: routing is the model's argument, and guessing it from prose
  would strand a correction phrased unusually.
- **Dedupe.** 0 duplicates in this window: no two bodies were byte-identical. The 21:38Z / 21:39Z pair the
  audit calls a duplicate differs by three word edits ("Two more"->"Two", "all 4"->"all four"), so exact
  matching misses it **by design** - similarity matching was explicitly rejected.
- **581.** The 10:03Z post that published it is *still sent* by the gate, because 581 did appear in a live store
  that turn; what was wrong was the interpretation, not the sourcing. The retraction of it (10:18Z) is held.
  The gate blocks figures that were never measured; it cannot tell you a measured figure was read wrongly,
  which is what `AGENTS.md`'s measurement contract is for.
