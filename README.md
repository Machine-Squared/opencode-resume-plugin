# @machineonamission/opencode-resume

OpenCode Desktop 2.6.0+ plugin: after an interrupted turn (manual stop, provider error,
inactivity), a **Resume** pill appears above an empty composer — one click continues the
assistant's turn.

- **OpenAI-compatible providers** (llama.cpp / llama-server via llama-swap, etc.):
  true token-level continuation. The interrupted partial response is kept in the request and the
  marker message is stripped from the outgoing request only, so the model continues exactly where
  it stopped.
- **Every other provider**: the marker survives as a user message — a normal "continue from where
  you left off" turn.

## Install (OpenCode Desktop)

Add to the `plugins` list in your OpenCode config:

```json
{ "plugins": ["@machineonamission/opencode-resume"] }
```

(or as `{ package = "@machineonamission/opencode-resume"; }` in NixOS-managed config). Restart
OpenCode Desktop. The plugin requires OpenCode **2.6.0 or newer**; its desktop half is a Rune
`plugin.toml` + CommonJS window plugin, not an Electron bundle.

For a remote-connected session, the server-side plugin must also be installed on the server that
owns the session. The desktop GUI calls that server using the session's `serverId` and workspace
`directory`.

## Usage

- Stop a turn mid-answer → a **Resume** pill appears for the resumable session when the active
  composer is empty.
- Click the pill, press Enter on the empty focused composer, or run `/resume`.
- "Dismiss resume" in the command palette hides the offer for the current interruption.
- Typing in the composer hides the pill; clearing the composer shows it again.

## Notes

- Continuation appears as a new assistant bubble (host behavior: each step is a new assistant
  message).
- `RESUME_MARKER` in `src/rpc.ts` must stay byte-exact — the server's `context` hook matches it
  verbatim to strip it from the request.
- RPC events are live-only. The GUI subscribes to `rpc.opencode-resume.changed` on all connected
  servers and resynchronizes with `list()` on load, route changes, and reconnects.
- See [CLAUDE.md](./CLAUDE.md) for architecture and debugging notes.
