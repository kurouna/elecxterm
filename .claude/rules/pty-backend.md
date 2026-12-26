---
paths:
  - "src-tauri/src/**/*.rs"
  - "src-tauri/Cargo.toml"
  - "src-tauri/tauri.conf.json"
  - "src-tauri/capabilities/*.json"
---

# Rust backend

`PtyManager` (`pty_manager.rs`) keeps a `DashMap<String, Arc<PtyInstance>>` for lock-free concurrent
access.

`create_pty()` spawns the shell via `portable-pty` (cwd falls back to the home dir; `pwsh` falls back to
`powershell.exe`), injects shell integration, then starts two dedicated threads:

1. **Reader** — blocking reads, raw bytes out over the `Channel<InvokeResponseBody>` (`Raw`).
2. **Waiter** — owns the child and blocks in `wait()`, then emits `pty-exit-{id}` with the exit code.

Kill goes through a cloned `ChildKiller`, so there is no polling and no lock contention. Writes take a
`parking_lot::Mutex` on the writer. `on_page_load` destroys every PTY when the
page reloads, since restarted shells (`_rN`) would otherwise be orphaned. `destroy_pty()` removes the entry from the DashMap, kills, and drops the instance on a blocking
thread, because `ClosePseudoConsole` can block.

Everything that can fail or touch a slow drive (cwd check, reader, writer) happens on the blocking thread
**before** the shell is spawned, so an error leaves no shell. `epoch` counts `destroy_all` calls: a shell
that was still starting when the page reloaded sees the change after registering and shuts itself down.

`window_state_flags()` leaves out `VISIBLE`: the window-state plugin would otherwise show the window before
the UI is ready (`revealWindow.ts` shows it).

The reader pauses while the frontend is behind (`flow_control.rs`). Anything that tears a PTY down must go
through `PtyInstance::shut_down`, which releases a paused reader first; `Drop` does the same for an instance
let go any other way. Shells still starting count toward `MAX_INSTANCES` (`starting`).

`tauri-plugin-single-instance` is registered in release builds only, so a dev build runs beside the
installed app.

Shell integration: cmd gets a `PROMPT` env prefixed with OSC 9;9; pwsh gets an `-EncodedCommand`
wrapping `prompt` (it restores a failed `$?` before calling the user's prompt, and reports 1 instead of the
stale `$LASTEXITCODE` when a new `$Error` entry shows that a cmdlet failed). A profile's `Set-StrictMode` applies to the script
too: never read a variable or property that may not exist, or the whole integration stops. `ELECXTERM_NO_SHELL_INTEGRATION` disables it.

`commands.rs` holds the Tauri IPC endpoints; they delegate to `PtyManager` and convert errors to strings
for IPC serialization.
