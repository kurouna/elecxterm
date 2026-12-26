---
paths:
  - "src/components/TitleBar.tsx"
  - "src/components/TabBar.tsx"
  - "src/components/PaneOverview.tsx"
  - "src/components/CommandPalette.tsx"
  - "src/components/SettingsPanel.tsx"
  - "src/components/ShortcutHelp.tsx"
  - "src/components/Prompt.tsx"
  - "src/components/NotificationOverlay.tsx"
  - "src/components/ui.tsx"
  - "src/theme.ts"
  - "src/ThemeContext.tsx"
  - "src/tabColors.ts"
  - "src/index.css"
  - "src/hooks/useWindowMaterial.ts"
---

# Window chrome, overlays and theming

## Title bar and tabs

Tabs live in the title bar. Dragging works through both `-webkit-app-region` and
`data-tauri-drag-region`; don't add an `onDoubleClick` maximize — the OS/Tauri already does it.
Window-drag space is a fixed `w-16` spacer that must survive any tab count. Tabs are `w-[200px]` and
shrink to 84px before the strip scrolls; they use `@container`, so keep an explicit width (containment
zeroes their intrinsic size). With a single tab, dragging the tab moves the window via `startDragging()`
after a 4 px move, so click and double-click still select and rename.

`crt-on` is dropped from a tab once its power-on animation has played (`poweredTabs` in `TabBar.tsx`):
reordering tabs makes React re-insert the DOM nodes, which would replay the animation, and
framer-motion would then measure the squashed tab as its layout and leave it shifted vertically.

Tab colors: `Tab.color` + `src/tabColors.ts` (`tabAccent`), shared by the tab bar and the overview. Text in
a tab's color uses `tabTextColor`, whose lightness depends on the theme.

A control inside a tab or pane header must stop `dblclick` (rename / zoom) as well as `pointerdown`.

## Overlays

`PaneOverview.tsx` shows all panes across tabs as live cards (`Ctrl+Shift+O`) and hosts the
hold-to-switch MRU mode (`Ctrl+Tab`, commit on Ctrl release; `services/modifiers.ts` tracks Ctrl so
quick taps work). `CommandPalette.tsx` is fuzzy search plus recents, with "Go to" pane/tab items only
while searching. `Prompt.tsx` is rename only. All but the overview share `Overlay` from `ui.tsx`,
which owns Esc, the Tab trap and the initial focus — don't add key listeners per dialog. It listens in
the bubble phase, so a component inside can claim a key with `preventDefault`.

What opens and closes inside `AnimatePresence` takes its `key` from `useOpenCount(open)` (`ui.tsx`). With a
fixed key, opening it again during its closing animation reuses the half-closed element: it stays squashed
out of sight, and focus and selection are not set up again, so keys leak into the shell. For a moment the
old and the new one are both there, so position it (`absolute` / `fixed`) or they sit side by side. An
exiting element keeps its last props. Clean up when
`useIsPresent()` turns false, not on unmount, which comes after the new one is already open.

A pane never auto-focuses while an overlay is open — keystrokes would leak into the shell.

The window chrome never keeps the keyboard: `returnFocus` in `App.tsx` runs after every click and gives
focus back to the active terminal unless an overlay, a menu, a text field or the find bar has it. Tab menus report
through `onMenuOpenChange`. In a menu, a row of buttons (`data-menu-row`) is one step for Up/Down.

## Theming

`ThemeContext.tsx` supports `dark / light / system`, stored in `localStorage["elecxterm-theme"]`, applied
as `data-theme` on `<html>`; CSS variables are defined in `src/index.css` with Tailwind v4 `@theme`.
`theme.ts` builds the xterm theme from those variables (background, foreground `--term-fg`, cursor,
selection, scrollbar) so UI and terminal stay in sync — only the ANSI 16 colors are defined in
`theme.ts`. Terminal color presets are `TERMINAL_SCHEMES` / `applyScheme`; the pane body background
follows the scheme background. Anything drawn over the terminal (find highlights, overview previews) takes
its colors from the terminal theme, not the UI theme.

Text needs a contrast of 4.5 on `--bg-main`, `--bg-surface` and `--bg-chrome` in both themes
(`e2e/review.spec.ts` checks it); on `bg-danger` use `text-danger-contrast`. Floating panels share the
`glass` utility.

Theme switches go through `runThemeTransition` (`src/themeTransition.ts`). Terminal appearance is applied
in a layout effect so the new View Transition snapshot already has the new colors — keep it that way.

`useWindowMaterial.ts` applies Mica / Mica Alt (Windows 11 only, detected via UA-CH) and sets
`<html data-material>` so CSS makes only the chrome and gaps translucent. The window theme is synced
with `setTheme`: null (follow the OS) while no material is used or the app theme is "system".
