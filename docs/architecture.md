# Architecture and Board Protocol

This document specifies how `pi-swarm` coordinates multiple Pi processes, the local IPC protocol between members and the controller, the wait/wake state machine, and the workspace isolation model.

## Process Topology

A swarm run comprises one host session (the **coordinator**) and one persistent `pi --mode rpc` child process per **worker** and **verifier**. The **monitor** runs inside the controller as a deterministic rule loop with zero model calls.

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ User's Pi session (coordinator)                                         │
│   src/index.ts  ──  /swarm commands, plan card, tray, board & triage UI │
│        │                                                                │
│        ▼                                                                │
│   SwarmController (src/controller/controller.ts)                        │
│     ├── LocalBoard (src/board/store.ts) ──► .pi/swarms/<run-id>/        │
│     │     ├── board.jsonl       (append-only post log)                  │
│     │     ├── plan.json         (atomic JSON snapshot)                  │
│     │     ├── members.json      (atomic JSON member state & usage)      │
│     │     ├── results.json      (atomic JSON end-of-run summary)        │
│     │     └── tools.json        (resolved SWARM.md tool texts)          │
│     ├── BoardServer (src/board/socket.ts) ──► Unix socket / Named pipe  │
│     ├── Monitor (src/controller/monitor.ts) ──► periodic rule checks    │
│     └── RpcChild[] (src/controller/rpc.ts) ──► stdin/stdout NDJSON RPC  │
│           │                                                             │
└───────────┼─────────────────────────────────────────────────────────────┘
            │  spawn: pi --mode rpc -e src/member.ts
            ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ Member Pi child (worker / verifier)                                     │
│   src/member.ts ── post_message, read_board, swarm_wait + guardrails    │
│   BoardClient (src/board/socket.ts) ◄──► BoardServer (local IPC)        │
└─────────────────────────────────────────────────────────────────────────┘
```

### Run Directory Layout

Each run gets a unique ID `<plan-id>-<YYYYMMDD-HHMMSS>-<4-hex>` under `.pi/swarms/<run-id>/` (with `.pi/swarms/.gitignore` containing `*` so run state stays out of `git status`):

| Path | Purpose |
| --- | --- |
| `board.jsonl` | Append-only newline-delimited JSON log of every `BoardEntry`. |
| `plan.json` | Run metadata: plan, base commit, team branch, policy, prompt sources and hash. |
| `members.json` | Current member state, worktree path, branch, session dir, token usage, wakes, and errors. |
| `results.json` | Final run summary, outcome (`done`, `stopped`, `failed`), worktree cleanup, and checkout diff. |
| `tools.json` | Merged `SWARM.md` tool descriptions read by `src/member.ts`. |
| `bin/git` | POSIX `git` wrapper prepended to member `PATH` to lift the worktree pin inside nested repos. |
| `worktrees/<id>/` | Per-member git worktree (worker branch `swarm/<run-id>/<id>`; verifier detached checkout). |
| `folders/<id>/` | Per-member folder in no-git mode, collected into `swarm-output/<run-id>/<id>/` on finish/stop. |
| `scratch/<id>/` | Private `$TMPDIR` / `PI_SWARM_SCRATCH` directory writable by that member. |
| `kept/<id>/` | Controller-owned archive of verifier edits/untracked collisions set aside before forced checkout. |
| `sessions/<id>/` | Pi session transcripts for each member generation (`<id>-<gen>` after `/swarm triage` replace). |

## Board Storage & Ordering (`src/board/store.ts`)

`SwarmController` is the sole writer to `LocalBoard`. Members never write to `board.jsonl` directly.

### `BoardEntry` Schema

```ts
interface BoardEntry {
  seq: number;                     // Strictly monotonic 1-based sequence number
  ts: number;                      // Wall-clock epoch milliseconds
  from: MemberId | "system" | "user";
  to: MemberId[];                  // Explicit recipients + @mentions (excluding author)
  kind: "brief" | "result" | "message" | "system" | "alert";
  text: string;                    // Trimmed non-empty body
  ref?: number;                    // Optional parent post seq (positive integer)
  wake?: MemberId[];               // Present when wake targets differ from `to`
}
```

### Ordering & Consistency Invariants

1. **Monotonic sequence numbers**: Every appended entry gets `seq = maxSeq + 1`. On reload from `board.jsonl`, entries are parsed line-by-line (supporting LF and CRLF), validated for integer `seq >= 1`, indexed by `seq` in an `O(1)` lookup map, and sorted by `seq` if out of order. With `recoverTruncated: true`, an incomplete trailing line written during an abrupt crash is ignored while earlier corrupt lines still fail loudly.
2. **Cursor invariants**: Each member's read cursor `cursors[member]` satisfies `0 <= cursor <= board.last`. `readSync` normalizes non-finite/negative `since` and `limit` values and clamps cursor updates to `board.last`, so a member passing an out-of-range `after` value can never advance its cursor past future posts.
3. **Posting does not advance the author's cursor**: A mention arriving between a member's last `read_board` and its `post_message` stays unread until read or handed over on `swarm_wait`.
4. **Recipient & mention resolution**: Explicit `to` entries (normalized case-insensitively against the roster) are merged with `@mentions` extracted by `parseMentions` (`src/board/mentions.ts`). Code spans (single or multi-backtick) and fenced code blocks (3+ backticks or tildes) are stripped before matching `@[a-z0-9][\w-]*` against the roster. Self-mentions are stripped.
5. **Wake expansion**: Under `board.wake`:
   - `mention` (default): wakes `entry.to`.
   - `thread`: adds all roster authors in the `ref` ancestor/descendant thread (resolved via `threadRoot` using the `bySeq` index with cycle protection).
   - `channel`: adds every roster member except the author and `monitor` (unless `monitor` is explicitly in `entry.to`).
6. **Atomic metadata writes**: `plan.json`, `members.json`, and `results.json` are written to a unique hidden temp file in `runDir` and atomically renamed into place so readers never observe torn JSON.

## Local IPC Wire Protocol (`src/board/socket.ts`)

Members communicate with the controller over local IPC using newline-delimited JSON (NDJSON, LF or CRLF terminated).

### Transport Endpoints

- **POSIX (macOS / Linux)**: Unix domain socket inside a private `0700` temporary directory created via `mkdtempSync`:
  - Default: `<baseDir>/pi-swarm-XXXXXX/board.sock`.
  - Long `TMPDIR` fallback: when the estimated path exceeds 100 bytes (macOS `sun_path` limit is 104 bytes including NUL), `BoardServer` automatically uses the compact name `<baseDir>/ps-XXXXXX/b.sock`. If still above 100 bytes, `listen()` cleans up the directory and rejects with an actionable error instructing the user to set a shorter `TMPDIR`.
- **Windows**: Per-run named pipe `\\.\pipe\pi-swarm-<uuid>`. Windows removes the pipe automatically when the last handle closes.

### Request & Reply Frames

Client → Server (`Wire`):

```json
{"id":1,"member":"worker-1","req":{"op":"post","draft":{"text":"Landed abc1234 @verifier","kind":"result"}}}
{"id":2,"member":"worker-1","req":{"op":"read","since":1,"limit":50}}
{"id":3,"member":"worker-1","req":{"op":"park","reason":"waiting for verifier"}}
```

For verifiers, `post` requests may also carry verification provenance:

- `tested?: string` (git mode): `HEAD` commit SHA recorded by `src/member.ts` when the verifier's last `bash` tool call ended.
- `ran?: { before: Record<string, string>; after: Record<string, string> }` (no-git mode): content + execute-bit fingerprints of the verifier's folder immediately before and after its last `bash` tool call.

Server → Client (`ReplyWire`):

```json
{"id":1,"ok":true,"result":{"entry":{...},"note":"..."}}
{"id":2,"ok":false,"error":"Unknown member @ghost"}
```

### Transport Reliability Guarantees

- **Per-connection FIFO serialization**: `BoardServer` chains `answer()` calls per socket so pipelined requests (such as `post` followed by `park`, or `read` followed by `park`) execute strictly in arrival order even when earlier handlers perform asynchronous git operations (`followTeam`, `behindNote`, `signOffNote`).
- **Frame validation & bounded buffering**: Invalid JSON, malformed wire frames, and lines exceeding `maxLineBytes` (default 16 MiB) are rejected cleanly without crashing either endpoint.
- **Single-flight `BoardClient.connect()`**: Concurrent `request()` calls share one in-flight socket handshake, preventing duplicate connections and handle leaks.
- **Safe disconnect & cleanup**:
  - `BoardServer` checks `sock.writable && !sock.destroyed` before writing late async replies, cleans up its temp directory if `listen()` fails, attaches a post-bind `error` handler, and makes `close()` idempotent.
  - `BoardClient` tracks sockets from handshake start so `close()` aborts in-flight connections, clears pending requests with deterministic errors, supports optional per-request `timeoutMs`, and reconnects cleanly if a closed client is reused.

## Child RPC Transport (`src/controller/rpc.ts`)

`RpcChild` manages one `pi --mode rpc` subprocess over `stdin`/`stdout` NDJSON:

- Outbound commands get sequential ids (`c1`, `c2`, …) matched against `{"type":"response","id":...}` replies with a 30 s default timeout (`unref`'d timers).
- Broken/destroyed `stdin` pipes reject immediately via write error callbacks instead of waiting for the command timeout.
- Any final unterminated stdout JSON line is flushed on `stdout` `end`.
- `stop(graceMs)` is idempotent: closes `stdin`, sends `SIGTERM`, and escalates to `SIGKILL` after `graceMs` (guarding `kill()` against already-exited processes).

## Wait/Wake State Machine & Race Prevention

```text
          ┌──────────────┐
          │   starting   │  (spawnChild + get_state probe)
          └──────┬───────┘
                 │ ready
                 ▼
          ┌──────────────┐  onPost(mention) -> wake() -> queue -> admit()
          │   waiting    │─────────────────────────────────────────────────┐
          └──────▲───────┘                                                 │
                 │ agent_settled (onSettled)                               ▼
                 │                                                 ┌──────────────┐
          ┌──────┴───────┐  tool_execution_start / end             │   working    │
          │     tool     │◄───────────────────────────────────────►│ (turnActive) │
          └──────────────┘                                         └──────────────┘
```

### Admission & Concurrency Control

- **Turn cap (`maxActiveTurns`)**: Active member turns plus the coordinator's active turn never exceed `policy.maxActiveTurns`. Excess wakes sit in a FIFO queue (`queue`), deduplicated per member (`m.queued` / `coordinatorQueued`).
- **Coordinator slot reservation**: When the coordinator's session is mid-turn (`setCoordinatorBusy(true)`), its queued wake waits at the front of the queue until the turn settles (`setCoordinatorBusy(false)`), preventing mid-turn interruptions and charging coordinator turns against the turn limit.
- **Budget reserve**: Before admitting a turn, `budgetAllows` reserves `max(maxTurnCost, estimate(20k in, 2k out))` per in-flight turn plus the new turn against `policy.budgetUsd`.

### Key Race-Prevention Invariants

1. **Check-before-park (`swarm_wait`)**: `swarm_wait` runs with `executionMode: "sequential"` so no parallel tool call in the same batch overlaps with checkout movement. If any unread mention exists when `op: "park"` arrives at `BoardServer`, the controller marks those posts read, updates a read-only verifier's checkout (`followTeam`), and returns `{ parked: false, unread }` so the member handles them in the same turn without a second wake.
2. **Park-to-settle window (`onSettled`)**: If a mention arrives in the narrow window after `op: "park"` returns `{ parked: true }` and before Pi emits `agent_settled`, `onSettled` checks both board-cursor progress (`cursor > cursorAtTurn`) and clean parking (`parkedThisTurn && !turnError && !aborted`), immediately re-waking the member instead of waiting for the 60 s monitor retry. Turns that fail without reading or parking are intentionally left to the monitor to avoid tight failure loops.
3. **Async checkout & replace guards**: `startTurn` and `onSettled` capture `m.generation` before `await followTeam()` / `await child.stats()` and abort stale state updates if the member was stopped, replaced, or killed while async work was in flight. `replace(id)` re-checks shutdown state before spawning a replacement child.
4. **Coordinator wait-loop caps**: `src/index.ts` and `SwarmController` bound unproductive coordinator turns (`COORDINATOR_POSTS_PER_TURN = 5`, `COORDINATOR_WAITS_PER_TURN = 3` for empty/duplicate `read_board` polls or `bash` `sleep` commands) and preserve any user input queued during a fallback abort.

## Workspace Isolation & Verification Provenance

### Git Repository Mode

- **Workers**: Dedicated git worktree on `swarm/<run-id>/<id>` branched from `HEAD` (or a private-index `snapshotCommit` in an unborn repo with no commits yet). Workers rebase onto and fast-forward push to the shared team branch `swarm/<run-id>/main`.
- **Verifier**: Detached scratch worktree (`--exclude-tools edit,write,codemode`). On each wake (and mid-turn `swarm_wait` handoff), `followTeam` archives any modified or colliding untracked files via `setAside` into `.pi/swarms/<run-id>/kept/verifier/` and moves the checkout to the latest team commit.
- **Guardrails**:
  - `write`/`edit` hooks (`outsideWorkspace` in `src/member.ts`) enforce realpath containment inside workspace or scratch and reject multi-hard-link files.
  - `bash` hooks (`bashRefusal` in `src/guard.ts`) parse shell structure (`parseBash`), blocking `cd`/writes outside workspace + scratch, `GIT_DIR` overrides, branch attachment outside the member's own branch, forced/non-run pushes, shared git config edits, stash writes, and worktree mutations.
  - Git environment pinning (`GIT_DIR`, `GIT_WORK_TREE`) plus the POSIX `bin/git` wrapper ensures git commands act on the member's worktree while lifting the pin inside nested repositories (submodules, test fixture repos) and for `git init`/`git clone`.
- **Sign-off provenance**: A verifier `result` post to `@coordinator` counts for `swarm_finish` only if it names the team branch head SHA, the verifier's checkout was at that SHA when posted, and its last `bash` command finished at that SHA.
- **Checkout integrity check**: At shutdown, `checkoutState` / `checkoutChanges` compares the user's checkout before and after the run (branch, HEAD, working tree file hashes including dirty submodules, index, `.git/config`, and non-run refs) and surfaces any unexpected changes.

### No-Git Subfolder Mode

- Each child works in `.pi/swarms/<run-id>/folders/<id>/`.
- A verifier sign-off counts only when no two workers conflict on the same file path, the verifier's folder matches every worker's non-generated files (SHA-256 content + execute bits), those files were present and unchanged both before and after the verifier's last `bash` command, and no worker files changed afterward.
- On run end, `collectFolder` copies each member's folder into `swarm-output/<run-id>/<id>/` without overwriting existing files or following symlinks.

## Shutdown & Stuck-Run Recovery

- **`swarm_finish`**: Single-shot (`finishing` / `ended` latches). Refused while turns are active (after `finishGraceMs`), work is unlanded/unverified, or a timed run has more than `warnMinutes` left—unless `blocker` is specified.
- **Stuck-run recovery (`checkStuck`)**: When `swarm_finish` is refused and everyone later parks with nothing unread, the monitor wakes the specific member(s) named by the refusal gaps (or `@coordinator` once progress occurred), up to `STUCK_WAKES = 2` times before stopping cleanly with a `cannotGoOn` explanation in `results.json`.
- **Automatic termination (`endStuck`)**: Runs also stop cleanly with `cannotGoOn` when budget cannot admit another turn, when all children have exited, or after `REFUSALS_WITHOUT_PROGRESS = 3` consecutive `swarm_finish` refusals with no intervening progress.
