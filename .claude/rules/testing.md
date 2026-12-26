---
paths:
  - "e2e/**"
  - "playwright.config.ts"
  - "src/dev/**"
  - "scripts/capture-screenshots.ps1"
---

# Tests and dev harness

`npm run test:e2e` runs the Playwright suite in `e2e/` against the dev server with the IPC mock, using
the installed Edge (`channel: "msedge"`). Run it after touching tab, pane or keybinding code.

- The mock shell asks for win32-input-mode (`CSI ? 9001 h`) as ConPTY does and decodes those keys back
  to text, so every spec types through that path; `e2e/win32-input.spec.ts` checks the sequences.
  `cargo test -- --ignored` checks the real ConPTY asks for it and takes them.
- `window.__ELECXTERM_MOCK__` exposes live PTY ids, an IPC log, the raw PTY input (`inputs`), `raw` (send
  output), `flow`, `emit` (Tauri events), `appLog` and `windowLog`
  (effects and theme of the window); `window.__ELECXTERM_REGISTRY__` (dev only) exposes
  terminals and snapshots. Keep the mock as strict as Tauri: it rejects `undefined` store values.
- The mock registers a PTY only once it has "started" (`delays.start`), and output may arrive before that,
  as with real shells. `delays.store` slows one store write, and `delays.failStart`
  makes the next shell fail to start.
- `e2e/unit.spec.ts` tests pure functions in Node, without a page.
- `e2e/regressions.spec.ts` and `e2e/review.spec.ts` hold one test per fixed bug. Write it first and see it fail.
- Before `page.reload()`, wait for the save with `expect.poll(() => stored(page, …))`, not a fixed time. To
  check that something does *not* happen, first wait for the event that would cause it.
- Before measuring positions, wait with `settled(page)`, not a fixed time: effects can start late.
- Don't dynamic-import app modules from a test: after HMR that yields a second module instance.
- `expectNoLeakedShells` asserts that live PTYs match the panes on screen.
- `e2e/terminal-recovery.spec.ts` crashes Edge's GPU process (CDP `Browser.crashGpuProcess`, with a fresh
  Edge per test since a few crashes turn the GPU off) and reads what the pane draws from a screenshot
  (`e2e/png.ts`). The mock's `flood N` sends N MB at once.

`cargo test` (in `src-tauri/`) runs the Rust unit tests; `cargo test -- --ignored` spawns real cmd and
PowerShell through ConPTY to check the shell-integration sequences.

Demo scenes: `?demo=<main|overview|switch|palette|settings>&theme=<dark|light>` replays the README
screenshot scenes (`src/dev/demo.ts`), and `./scripts/capture-screenshots.ps1` re-shoots them into
`docs/screenshots/` with headless Edge (the dev server must be running).
