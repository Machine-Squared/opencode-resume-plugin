# opencode-resume

OpenCode Desktop 2.6.0+ (Rune) plugin: when a turn is interrupted (manual stop, provider error,
any non-success end), a **Resume** pill appears above an empty composer; clicking it continues the
assistant turn. For generic OpenAI-compatible providers (llama.cpp / llama-server and anything else
resolving to the `openai-compatible` provider package) it does true token-level continuation; for
every other provider it falls back to the standard synthetic-user "continue" message.

## How it works

- **Server part (`src/index.ts`)** owns all state (survives window reloads):
  - Subscribes to `session.execution.started/succeeded/failed/interrupted` + `session.deleted` +
    `provider.updated`. Any non-success end marks the session resumable (reason `user` / `failed` /
    `inactivity` / `shutdown`); `superseded` interrupts are NOT resumable (a new prompt took over).
  - Exposes RPC `opencode-resume` (`src/rpc.ts`): `resume({sessionID})`, `list({})`, event `changed`
    (live-only → GUI resyncs via `list()` on load/reconnect/session switch).
  - `resume()` guards that the stored history tail is an assistant message with non-empty text, then
    admits `RESUME_MARKER` (see `src/rpc.ts`) as a `delivery: "steer"` synthetic — this wakes the
    idle session (synthetic admit → execution.wake) and creates a new assistant step. If no flushed
    partial text exists, it still admits the marker as a normal continue message.
  - `session.hook("context")`: if a token-resume is pending and the request's provider package
    matches the openai-compatible hints, the trailing marker user-message is **popped from the
    outgoing request only** (history keeps it) → request ends on the assistant partial →
    llama.cpp/llama-server continues decoding at the token level. For other providers the marker
    stays as a user message that instructs the model to continue (the standard shape).

- **GUI part (`gui/init.js`, loaded directly from `gui/plugin.toml`)**:
  - Uses `plugin.defineWindow` and contract `1.21`, compatible with OpenCode 2.6.0's Rune desktop.
  - `ComposerPill` "Resume" (warning tone) above the composer while resumable and the active
    composer is empty. Rune has no supported DOM send-button patch, so the old Electron button
    mutation is intentionally not reproduced.
  - Hidden Enter command: on an empty, focused composer of a resumable session, Enter resumes
    instead of doing nothing; otherwise it returns `false` to reach the normal composer.
  - `/resume` slash + palette commands; "Dismiss resume" command.
  - Resumable state = server truth (RPC event `changed` + `list()` resync); optimistic clear on
    click, restored by a subsequent `list()` if the call fails.
  - Every RPC call uses `{ server: session.serverId, directory: session.directory }`; list calls
    explicitly pass `{}`. RPC events are subscribed with `{ server: "*" }` and keyed by server and
    session id.

## Files

- `src/rpc.ts` — shared RPC contract + `RESUME_MARKER` (exact-match invariant with server hook).
- `src/index.ts` — server part (events, RPC, context hook), unchanged by the Rune migration.
- `gui/plugin.toml` — Rune manifest (contract 1.21, `server-write` capability).
- `gui/init.js` — CommonJS Rune window half (pill, commands, RPC state and events).
- `gui/tsconfig.json` — scoped Rune JavaScript typecheck using `@opencode/plugin@2.6.0` declarations.

## Build / install / dev

```sh
npm install
npm run typecheck   # server TypeScript + Rune GUI JavaScript
npm run build       # validation alias for typecheck; Rune loads source directly
```

Shipped as public npm package `@machineonamission/opencode-resume` (public GitHub:
`machineonamission/opencode-resume-plugin`). Production entry lives in the `plugins` list of
`~/Projects/NIXOS/modules/llm/opencode/settings.nix` — `~/.config/opencode/opencode.json` is
generated, never edit it. For dev iteration on the desktop, temporarily use the absolute path
`/home/melody/Projects/opencode-resume-plugin` as the plugin entry instead of the package name;
Rune can hot-reload the GUI source. Restart OpenCode Desktop after server-part changes.

Publishing: `npm login` (needs the `@machineonamission` npm org created on npmjs.com), bump
`version`, `npm publish` (`--access public`). The unscoped `opencode-resume` name is TAKEN on
npm by an unrelated package — never use it.

## RPC debugging notes

- **RPC input wrapping**: the HTTP route `/api/rpc/:rpcID/:method` expects `{"input": <method
  input>}`; the Rune `Server.RpcAsync` API wraps the supplied input automatically. Always call
  `list` with an explicit `{}` because the server validates the method input as an object.
- **RPC handlers MUST be async** — the dispatcher does `handler(i).then(...)`; a sync handler
  crashes with `rpc.internal` (`t(i).then is not a function`). `list()` is `async` for this reason.
- **RPC responses**: Rune exposes the raw HTTP response body. OpenCode wraps method results in
  `{ "output": ... }`; `gui/init.js` unwraps `response.json.output` (and accepts a bare body for
  older hosts). Rune also supports parsing `response.text` if `json` is absent.
- **Stored history tail after an interrupt is an `idle` marker message** (`{type:"idle", outcome}`),
  not the assistant turn — the resume guard scans backwards past trailing `idle`/`system` messages.
- **Partial text flush timing**: streamed deltas are batched (~100 ms) and the stored assistant
  `content` blocks materialize in chunks; a `publisher.flush()` runs even on abort
  (`Effect.ensuring` in `runner/step.ts`) before `failAssistant(STEP_INTERRUPTED)`. Real mid-answer
  stops usually persist a partial text block; stops before the first flush leave `content: []`.
- **Guard only counts `text` blocks** (not `reasoning`): token continuation needs the assistant tail
  to carry the partial answer.
- Desktop config: `~/.config/opencode/opencode.json` is GENERATED by NixOS
  (`~/Projects/NIXOS/modules/llm/opencode`) — the plugin entry lives there; do not edit the generated
  file.
- **Plugin loader**: target must be an **absolute path** or an **npm target** — git URLs are NOT
  supported. The package's `./gui-experimental` export resolves to `gui/plugin.toml` and is
  classified by `@opencode/plugin@2.6.0` as `psychoscript`.

## Rune contract 1.21 notes

- API surface was verified against npm `@opencode/plugin@2.6.0` declarations and the 2.6.0 Rune API
  reference.
- `Server.RpcAsync` is available since contract 1.15 and is satisfied by the manifest's
  `server-write` capability in 1.21. Newer contracts add `server-rpc`, but it is not needed for the
  2.6.0 target.
- `Sessions.List({ server: "*" })`, `Server.OnEvent(..., { server: "*" })`, and RPC options with
  `server`/`directory` are available in contract 1.21 (introduced in 1.14/1.15).
- Rune signals use `.Connect`, `.Once`, and `.Wait`; local UI state changes should call
  `ctx.CreateSignal().Fire()` and/or a contribution's `.Refresh()`.
- Rune render callbacks (`show`) must be synchronous. Async RPC work belongs in command handlers or
  signal callbacks/tasks.
- There is no supported DOM send-button API in Rune; use the composer pill and commands instead.
- `session.synthetic` admits an inbox item AND wakes execution; the context hook mutates only the
  outgoing request, never stored history.

## Test checklist (manual, in OpenCode Desktop)

1. Start a long answer on a llama.cpp (openai-compatible) session, hit stop mid-stream → Resume pill
   appears when the composer is empty.
2. Click it → new assistant bubble continues from the partial tail (verify token-wise continuation
   on the llama-server side, e.g. no repeated text).
3. Same on an Anthropic/OpenAI session → marker survives into request (check logs), model continues
   as a normal "continue" turn.
4. Interrupt right after a tool call → resume still works (marker kept even for compatible providers
   is fine; strip only affects the request shape).
5. Provider error (stop llama-server mid-stream) → same affordance via `execution.failed`.
6. Type into composer → pill hides; clear it → pill returns. Empty + Enter still resumes.
7. Restart the desktop app mid-interrupted-state → pill reappears (list() resync).
8. Repeat with a remote-connected session → RPC requests use that session's server and directory,
   not the desktop sidecar.
