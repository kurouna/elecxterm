import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { TitleBar } from "./components/TitleBar";
import { TabBar } from "./components/TabBar";
import { TabContent } from "./components/TabContent";
import { StatusBar } from "./components/StatusBar";
import { CommandPalette } from "./components/CommandPalette";
import { Prompt, PromptRequest } from "./components/Prompt";
import { PaneOverview, OverviewMode } from "./components/PaneOverview";
import { ShortcutHelp } from "./components/ShortcutHelp";
import { SettingsPanel } from "./components/SettingsPanel";
import { runThemeTransition } from "./themeTransition";
import { NotificationOverlay, Toast, ToastAction, ToastType } from "./components/NotificationOverlay";
import { PaneActions, PaneActionsContext, PaneUi, PaneUiContext } from "./components/PaneContext";
import { ptyBridge } from "./pty-bridge";
import { useLayout, DEFAULT_FONT_FAMILY, DEFAULT_FONT_SIZE, DEFAULT_PREFERENCES, MAX_PANES } from "./hooks/useLayout";
import { useFileDrop } from "./hooks/useFileDrop";
import { useKeybinds } from "./hooks/useKeybinds";
import { useWindowMaterial } from "./hooks/useWindowMaterial";
import { useCommandNotifications } from "./hooks/useCommandNotifications";
import { applyScheme } from "./theme";
import { CommandItem } from "./types";
import { Theme, useTheme } from "./ThemeContext";
import { clearTerminal, focusTerminal, getRunningCommand, restartTerminal, setTerminalBehavior } from "./services/terminalRegistry";
import { revealWindow } from "./services/revealWindow";
import { paneStateStore } from "./services/PaneStateStore";
import { collectPaneIds, findPane, tabTitle } from "./services/paneInfo";
import { ConfirmDialog, ConfirmRequest } from "./components/ConfirmDialog";
import { FontSizeHud } from "./components/FontSizeHud";
import { WelcomeCard } from "./components/WelcomeCard";
import { KEYS } from "./keymap";
import { DEFAULT_SHELL, PWSH_SHELL, shellChoices } from "./shells";
import { flyFrom, paneElement, powerOff, powerOn, suppressTabFlash, tabContentElement } from "./services/crt";

/** 確認ダイアログに並べる貼り付け内容の行数 */
const PASTE_PREVIEW_LINES = 8;

/** 実行中のコマンド（シェル統合で分かっているもの） */
function runningCommands(paneIds: string[]): string[] {
  return paneIds.map(getRunningCommand).filter((c): c is string => !!c);
}

type Overlay =
  | { kind: "palette" }
  | { kind: "help" }
  | { kind: "settings" }
  | { kind: "overview"; mode: OverviewMode; direction: 1 | -1 }
  | null;

function App() {
  const { theme, setTheme, resolvedTheme, terminalTheme } = useTheme();
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [prompt, setPrompt] = useState<PromptRequest | null>(null);
  const [findPaneId, setFindPaneId] = useState<string | null>(null);
  const [homeDir, setHomeDir] = useState<string | undefined>(undefined);
  const toastId = useRef(0);

  const notify = useCallback(
    (message: string, type: ToastType = "warning", extra?: { detail?: string; action?: ToastAction }) => {
      toastId.current += 1;
      const id = toastId.current;
      // 同じ内容が連続した場合は積み重ねず置き換える
      setToasts((prev) =>
        [
          ...prev.filter((t) => t.message !== message || t.detail !== extra?.detail),
          { id, message, type, ...extra },
        ].slice(-4)
      );
    },
    []
  );
  const dismissToast = useCallback((id: number) => setToasts((prev) => prev.filter((t) => t.id !== id)), []);

  const canCloseWindowRef = useRef<() => boolean>(() => true);
  const layout = useLayout({ onNotification: notify, canCloseWindow: () => canCloseWindowRef.current() });
  const {
    isLoaded,
    tabs,
    activeTab,
    activeTabId,
    activePane,
    fontFamily,
    fontSize,
    showPaneHeaders,
  } = layout;
  const { preferences } = layout;

  // 端末の配色: プリセットが選ばれていればそれを、無ければ UI テーマ由来の配色を使う
  const effectiveTerminalTheme = useMemo(
    () => applyScheme(terminalTheme, preferences.colorScheme, resolvedTheme),
    [terminalTheme, preferences.colorScheme, resolvedTheme]
  );

  // Windows 11 の Mica / Mica Alt
  const micaSupported = useWindowMaterial(preferences.windowMaterial, theme);

  // 長時間コマンドの完了通知
  useCommandNotifications({
    thresholdSeconds: preferences.notifyAfterSeconds,
    tabs,
    notify,
    focusPane: layout.focusPane,
  });

  // ホームディレクトリ（パスの ~ 表記と開始ディレクトリの既定値に使う）
  useEffect(() => {
    ptyBridge.getDefaultCwd().then(setHomeDir).catch(() => {});
  }, []);

  // セッションを復元してからウィンドウを表示する（空の画面がちらつかないように）
  useEffect(() => {
    if (!isLoaded) return;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        revealWindow();
      });
    });
  }, [isLoaded]);

  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const overlayOpen = overlay !== null || prompt !== null || confirm !== null;
  const closeConfirm = useCallback(() => setConfirm(null), []);

  // ---- フォーカス ---------------------------------------------------------
  const focusRef = useRef({ activePane, overlayOpen });
  focusRef.current = { activePane, overlayOpen };
  const menuOpenRef = useRef(false);
  /**
   * 入力先をアクティブな端末へ戻す。ウィンドウの枠（タブ・ボタン・ステータスバー）は操作しても
   * フォーカスを持ち続けない。ダイアログ・メニューの表示中や、入力欄を使っている間は何もしない。
   */
  const returnFocus = useCallback(() => {
    requestAnimationFrame(() => {
      const { activePane, overlayOpen } = focusRef.current;
      if (overlayOpen || menuOpenRef.current || !activePane) return;
      // 検索バーのボタンは、キーボードで押しても続けて使える
      if (!document.activeElement?.closest("input, textarea, [role=search]")) focusTerminal(activePane);
    });
  }, []);
  useEffect(() => {
    // 途中で伝播を止める部品があるので capture で受ける
    window.addEventListener("click", returnFocus, true);
    window.addEventListener("auxclick", returnFocus, true);
    return () => {
      window.removeEventListener("click", returnFocus, true);
      window.removeEventListener("auxclick", returnFocus, true);
    };
  }, [returnFocus]);
  const handleMenuOpenChange = useCallback(
    (open: boolean) => {
      menuOpenRef.current = open;
      if (!open) returnFocus();
    },
    [returnFocus]
  );

  useFileDrop({ enabled: !overlayOpen, focusPane: layout.focusPane });

  // 自動コピーと、複数行の貼り付けの確認
  useEffect(() => {
    setTerminalBehavior({
      copyOnSelect: preferences.copyOnSelect,
      confirmPaste: !preferences.warnMultilinePaste
        ? null
        : (text, paste) => {
            const lines = text.replace(/[\r\n]+$/, "").split(/\r\n|\r|\n/);
            const hidden = lines.length - PASTE_PREVIEW_LINES;
            setConfirm({
              title: "Paste multiple lines?",
              message: `The shell may run each of these ${lines.length} lines as soon as it is pasted.`,
              items: [...lines.slice(0, PASTE_PREVIEW_LINES), ...(hidden > 0 ? [`… ${hidden} more`] : [])],
              confirmLabel: "Paste",
              tone: "neutral",
              onConfirm: paste,
            });
          },
    });
  }, [preferences.copyOnSelect, preferences.warnMultilinePaste]);

  /**
   * コマンドを止める操作のガード。シェル統合で「コマンド実行中」と分かっているペインを含む場合は
   * 確認を挟む（開発サーバーなどを Ctrl+Shift+W のうっかりで止めてしまわないように）。
   */
  const guardRunning = useCallback(
    (paneIds: string[], title: string, confirmLabel: string, run: () => void, action = "Closing") => {
      const running = runningCommands(paneIds);
      if (running.length === 0) {
        run();
        return;
      }
      setConfirm({
        title,
        message:
          running.length === 1
            ? `A command is still running. ${action} will stop it.`
            : `${running.length} commands are still running. ${action} will stop them.`,
        items: running,
        confirmLabel,
        onConfirm: run,
      });
    },
    []
  );
  /**
   * 閉じる演出: 見えているペイン・タブは CRT の電源オフを再生してから取り除く。
   * 再生中に同じものをもう一度閉じようとしても二重には閉じない。
   */
  const closingRef = useRef(new Set<string>());
  const activeTabIdRef = useRef(activeTabId);
  activeTabIdRef.current = activeTabId;
  /** 閉じる演出を再生中のタブ。タブバーはこれを見て、上端のラインを先に消し始める */
  const [closingTabIds, setClosingTabIds] = useState<ReadonlySet<string>>(new Set());
  const markTabClosing = useCallback((tabId: string, closing: boolean) => {
    setClosingTabIds((prev) => {
      const next = new Set(prev);
      if (closing) next.add(tabId);
      else next.delete(tabId);
      return next;
    });
  }, []);

  const closePaneAnimated = useCallback(
    async (paneId: string, animate = true) => {
      if (closingRef.current.has(paneId)) return;
      closingRef.current.add(paneId);
      const tab = tabs.find((t) => findPane(t.layout, paneId));
      // タブ最後のペインならタブごと閉じる。そのタブのラインも同時に消し始める
      const closesTab = tab !== undefined && collectPaneIds(tab.layout).length === 1;
      if (closesTab) markTabClosing(tab.id, true);
      try {
        if (animate && tab?.id === activeTabIdRef.current) await powerOff(paneElement(paneId));
        layout.closePane(paneId);
      } finally {
        closingRef.current.delete(paneId);
        if (closesTab) markTabClosing(tab.id, false);
      }
    },
    [tabs, layout.closePane, markTabClosing]
  );
  const closeTabAnimated = useCallback(
    async (tabId: string) => {
      if (closingRef.current.has(tabId)) return;
      closingRef.current.add(tabId);
      markTabClosing(tabId, true);
      try {
        if (tabId === activeTabIdRef.current) await powerOff(tabContentElement(tabId), 320);
        layout.closeTab(tabId);
      } finally {
        closingRef.current.delete(tabId);
        markTabClosing(tabId, false);
      }
    },
    [layout.closeTab, markTabClosing]
  );

  /** ペインを新しいタブへ移す: 元の場所で電源オフし、新しいタブで電源オンする */
  const movePaneToNewTabAnimated = useCallback(
    async (paneId: string) => {
      const tab = tabs.find((t) => findPane(t.layout, paneId));
      // 1 枚だけのタブからは移せない（useLayout が通知する）ので演出せずにそのまま渡す
      if (!tab || collectPaneIds(tab.layout).length < 2) {
        layout.movePaneToNewTab(paneId);
        return;
      }
      if (closingRef.current.has(paneId)) return;
      closingRef.current.add(paneId);
      try {
        if (tab.id === activeTabIdRef.current) await powerOff(paneElement(paneId), 280);
        // 新しいタブへの切り替えは明滅ではなく、ペインの電源オンで見せる
        suppressTabFlash();
        layout.movePaneToNewTab(paneId);
        requestAnimationFrame(() => powerOn(paneElement(paneId), 420));
      } finally {
        closingRef.current.delete(paneId);
      }
    },
    [tabs, layout.movePaneToNewTab]
  );

  const closePaneSafe = useCallback(
    (paneId: string, animate = true) =>
      guardRunning([paneId], "Close pane?", "Close pane", () => void closePaneAnimated(paneId, animate)),
    [guardRunning, closePaneAnimated]
  );
  const closeTabSafe = useCallback(
    (tabId: string) => {
      const tab = tabs.find((t) => t.id === tabId);
      if (!tab) return;
      guardRunning(collectPaneIds(tab.layout), "Close tab?", "Close tab", () => void closeTabAnimated(tabId));
    },
    [tabs, guardRunning, closeTabAnimated]
  );
  const closeOtherTabsSafe = useCallback(
    (keepId: string) => {
      const ids = tabs.filter((t) => t.id !== keepId).flatMap((t) => collectPaneIds(t.layout));
      guardRunning(ids, "Close other tabs?", "Close tabs", () => layout.closeOtherTabs(keepId));
    },
    [tabs, guardRunning, layout.closeOtherTabs]
  );
  const restartPaneSafe = useCallback(
    (paneId: string) =>
      guardRunning([paneId], "Restart shell?", "Restart", () => restartTerminal(paneId), "Restarting"),
    [guardRunning]
  );
  // ウィンドウを閉じるとき。確認が要るなら閉じるのを取り消し、確定されたら保存してから閉じ直す
  canCloseWindowRef.current = () => {
    const ids = tabs.flatMap((t) => collectPaneIds(t.layout));
    if (runningCommands(ids).length === 0) return true;
    // 最小化したままタスクバーから閉じられても、確認が見えるようにする
    getCurrentWindow().unminimize().catch(() => {});
    guardRunning(ids, "Close elecxterm?", "Close", () => {
      void layout.saveNow().finally(() => getCurrentWindow().destroy());
    });
    return false;
  };

  const closeOverlay = useCallback(() => setOverlay(null), []);
  const closePrompt = useCallback(() => setPrompt(null), []);
  const toggleOverlay = useCallback(
    (next: Exclude<Overlay, null>) => {
      // 確認や名前の入力に答えるまでは、その裏で別のものを開かない
      if (confirm || prompt) return;
      setOverlay((cur) => (cur?.kind === next.kind ? null : next));
    },
    [confirm, prompt]
  );

  const openFind = useCallback(
    (paneId: string) => {
      layout.focusPane(paneId);
      setFindPaneId(paneId);
    },
    [layout.focusPane]
  );
  const closeFind = useCallback(() => {
    setFindPaneId(null);
    if (findPaneId) requestAnimationFrame(() => focusTerminal(findPaneId));
  }, [findPaneId]);

  /** テーマを切り替える（押した位置から円形に広がるトランジション付き） */
  const changeTheme = useCallback(
    (next: Theme, origin?: { x: number; y: number }) => {
      if (next !== theme) runThemeTransition(() => setTheme(next), origin);
    },
    [theme, setTheme]
  );
  const toggleTheme = useCallback(
    (origin?: { x: number; y: number }) => changeTheme(resolvedTheme === "dark" ? "light" : "dark", origin),
    [changeTheme, resolvedTheme]
  );

  const copyText = useCallback(
    (text: string) => {
      navigator.clipboard
        .writeText(text)
        .then(() => notify("Copied to clipboard", "success"))
        .catch(() => notify("Could not access the clipboard", "error"));
    },
    [notify]
  );

  const splitActive = useCallback(
    (direction: "horizontal" | "vertical", shell?: string) => {
      if (activePane) layout.splitPane(activePane, direction, { shell });
    },
    [activePane, layout.splitPane]
  );

  const openRenamePrompt = useCallback(() => {
    if (!activeTab) return;
    setPrompt({
      title: "Rename tab",
      confirmLabel: "Rename",
      description: "Leave empty to name the tab automatically after its active pane.",
      defaultValue: activeTab.renamed ? activeTab.name : "",
      placeholder: tabTitle(activeTab, paneStateStore.getAllStates()),
      onSubmit: (name) => layout.renameTab(activeTab.id, name),
    });
  }, [activeTab, layout.renameTab]);

  const handleQuickSwitch = useCallback(
    (direction: 1 | -1) => {
      if (layout.totalPanes < 2) return;
      setOverlay({ kind: "overview", mode: "switch", direction });
    },
    [layout.totalPanes]
  );

  /**
   * ズームの切り替え。ペインは最終の大きさで一度だけ配置し、元の位置から飛ばす（FLIP）。
   * ペイン見出しのボタンは自分の ID を渡す（フォーカス移動の反映を待たずに正しいペインを動かすため）。
   */
  const toggleZoomAnimated = useCallback(
    (paneId?: string) => {
      const target = paneId ?? activePane;
      const from = paneElement(target)?.getBoundingClientRect();
      layout.toggleZoom();
      requestAnimationFrame(() => flyFrom(paneElement(target), from));
    },
    [activePane, layout.toggleZoom]
  );

  const handleOverviewSelect = useCallback(
    (paneId: string) => {
      setOverlay(null);
      // 別のタブへ移るときも、明滅ではなくペインの電源オンだけを見せる
      suppressTabFlash();
      layout.focusPane(paneId);
      // 選んだペインに「チャンネルが合う」電源オン演出
      requestAnimationFrame(() => powerOn(paneElement(paneId), 380));
    },
    [layout.focusPane]
  );

  /** 端末まわりの設定を既定に戻す。まとめて変わるので、取り消せるようにする */
  const resetTerminalSettings = () => {
    const changed =
      fontFamily !== DEFAULT_FONT_FAMILY ||
      fontSize !== DEFAULT_FONT_SIZE ||
      !showPaneHeaders ||
      (Object.keys(DEFAULT_PREFERENCES) as (keyof typeof DEFAULT_PREFERENCES)[]).some((k) => preferences[k] !== DEFAULT_PREFERENCES[k]);
    // もう一度押しても、戻す前の設定へ取り消せるままにする
    if (!changed) return;
    layout.updateFontFamily(DEFAULT_FONT_FAMILY);
    layout.updateFontSize(DEFAULT_FONT_SIZE);
    layout.updatePreferences(DEFAULT_PREFERENCES);
    layout.setShowPaneHeaders(true);
    notify("Terminal settings were reset", "success", {
      action: {
        label: "Undo",
        run: () => {
          layout.updateFontFamily(fontFamily);
          layout.updateFontSize(fontSize);
          layout.updatePreferences(preferences);
          layout.setShowPaneHeaders(showPaneHeaders);
        },
      },
    });
  };

  // キーバインドの設定（既存のキーはすべて維持）
  useKeybinds({
    overlayOpen,
    isMenuOpen: () => menuOpenRef.current,
    onCommandPalette: () => toggleOverlay({ kind: "palette" }),
    onPaneOverview: () => toggleOverlay({ kind: "overview", mode: "browse", direction: 1 }),
    onQuickSwitch: handleQuickSwitch,
    onShortcutHelp: () => toggleOverlay({ kind: "help" }),
    onSettings: () => toggleOverlay({ kind: "settings" }),
    onFind: () => activePane && (findPaneId === activePane ? closeFind() : openFind(activePane)),
    onNewTab: () => layout.addTab(),
    onNextTab: layout.nextTab,
    onPrevTab: layout.prevTab,
    onGoToTab: layout.goToTab,
    onNextPane: layout.nextPane,
    onPrevPane: layout.prevPane,
    onFirstPane: layout.firstPane,
    onLastPane: layout.lastPane,
    onSplitHorizontal: (shell) => splitActive("horizontal", shell),
    onSplitVertical: (shell) => splitActive("vertical", shell),
    onClosePane: () => activePane && closePaneSafe(activePane),
    onToggleZoom: () => toggleZoomAnimated(),
    onFontSizeUp: () => layout.updateFontSize((s) => s + 1),
    onFontSizeDown: () => layout.updateFontSize((s) => s - 1),
    onFontSizeReset: () => layout.updateFontSize(DEFAULT_FONT_SIZE),
  });

  // tabs やアクティブペインに依る操作は、呼ばれた時点の最新のものを使う。
  // 参照を変えないことで、フォーカスを移すたびに全ペインを描き直すのを防ぐ
  const paneHandlers = { closePaneSafe, toggleZoomAnimated, movePaneToNewTabAnimated, closeFind };
  const paneHandlersRef = useRef(paneHandlers);
  paneHandlersRef.current = paneHandlers;
  const paneActions: PaneActions = useMemo(
    () => ({
      focusPane: layout.focusPane,
      splitPane: (paneId, direction, options) => void layout.splitPane(paneId, direction, options),
      closePane: (paneId) => paneHandlersRef.current.closePaneSafe(paneId),
      toggleZoom: (paneId) => paneHandlersRef.current.toggleZoomAnimated(paneId),
      movePaneToNewTab: (paneId) => void paneHandlersRef.current.movePaneToNewTabAnimated(paneId),
      openFind,
      closeFind: () => paneHandlersRef.current.closeFind(),
      updateRatio: layout.updateRatio,
    }),
    [layout.focusPane, layout.splitPane, openFind, layout.updateRatio]
  );

  const paneUi: PaneUi = useMemo(
    () => ({
      fontFamily,
      fontSize,
      terminalTheme: effectiveTerminalTheme,
      showHeaders: showPaneHeaders,
      findPaneId,
      homeDir,
      overlayOpen,
      preferences,
    }),
    [fontFamily, fontSize, effectiveTerminalTheme, showPaneHeaders, findPaneId, homeDir, overlayOpen, preferences]
  );

  const activePaneNode = activeTab ? findPane(activeTab.layout, activePane) : undefined;
  const multiPane = activeTab ? activeTab.layout.type !== "pane" : false;

  const commands: CommandItem[] = useMemo(
    () => [
      { id: "overview", label: "Show Pane Overview", shortcut: KEYS.overview, category: "View", keywords: "expose mission control all panes switch", action: () => setOverlay({ kind: "overview", mode: "browse", direction: 1 }) },
      { id: "shortcuts", label: "Show Keyboard Shortcuts", shortcut: KEYS.help, category: "View", keywords: "help keys", action: () => setOverlay({ kind: "help" }) },
      { id: "toggle-headers", label: showPaneHeaders ? "Hide Pane Headers" : "Show Pane Headers", category: "View", action: layout.togglePaneHeaders },
      ...shellChoices(preferences.defaultShell).map(({ id, shell, label, shortcut }) => ({
        id,
        label: `New Tab (${label})`,
        shortcut,
        category: "Tab",
        action: () => layout.addTab(shell),
      })),
      { id: "rename-tab", label: "Rename Tab…", category: "Tab", action: openRenamePrompt },
      { id: "next-tab", label: "Next Tab", shortcut: KEYS.nextTab, category: "Tab", action: layout.nextTab },
      { id: "prev-tab", label: "Previous Tab", shortcut: KEYS.prevTab, category: "Tab", action: layout.prevTab },
      { id: "close-tab", label: "Close Tab", category: "Tab", action: () => activeTabId && closeTabSafe(activeTabId) },
      { id: "close-other-tabs", label: "Close Other Tabs", category: "Tab", action: () => activeTabId && closeOtherTabsSafe(activeTabId) },
      { id: "split-right-cmd", label: "Split Right (Command Prompt)", shortcut: KEYS.splitRightCmd, category: "Pane", action: () => splitActive("horizontal", DEFAULT_SHELL) },
      { id: "split-down-cmd", label: "Split Down (Command Prompt)", shortcut: KEYS.splitDownCmd, category: "Pane", action: () => splitActive("vertical", DEFAULT_SHELL) },
      { id: "split-right-ps", label: "Split Right (PowerShell)", shortcut: KEYS.splitRightPwsh, category: "Pane", action: () => splitActive("horizontal", PWSH_SHELL) },
      { id: "split-down-ps", label: "Split Down (PowerShell)", shortcut: KEYS.splitDownPwsh, category: "Pane", action: () => splitActive("vertical", PWSH_SHELL) },
      { id: "zoom", label: activeTab?.zoomed ? "Restore Pane Layout" : "Zoom Pane", shortcut: KEYS.zoom, category: "Pane", keywords: "maximize", action: () => toggleZoomAnimated() },
      { id: "equalize", label: "Equalize Pane Sizes", category: "Pane", keywords: "balance even", action: layout.equalizePanes },
      { id: "move-to-tab", label: "Move Pane to New Tab", category: "Pane", keywords: "break detach", action: () => activePane && void movePaneToNewTabAnimated(activePane) },
      { id: "next-pane", label: "Next Pane", shortcut: KEYS.nextPane, category: "Pane", action: layout.nextPane },
      { id: "prev-pane", label: "Previous Pane", shortcut: KEYS.prevPane, category: "Pane", action: layout.prevPane },
      { id: "first-pane", label: "First Pane", shortcut: KEYS.firstPane, category: "Pane", action: layout.firstPane },
      { id: "last-pane", label: "Last Pane", shortcut: KEYS.lastPane, category: "Pane", action: layout.lastPane },
      { id: "close-pane", label: "Close Pane", shortcut: KEYS.closePane, category: "Pane", action: () => activePane && closePaneSafe(activePane) },
      { id: "find", label: "Find in Terminal", shortcut: KEYS.find, category: "Terminal", keywords: "search", action: () => activePane && openFind(activePane) },
      { id: "clear", label: "Clear Scrollback", category: "Terminal", action: () => activePane && clearTerminal(activePane) },
      { id: "restart", label: "Restart Shell", category: "Terminal", keywords: "respawn reload", action: () => activePane && restartPaneSafe(activePane) },
      {
        id: "copy-cwd",
        label: "Copy Current Directory Path",
        category: "Terminal",
        action: () => {
          const cwd = paneStateStore.getPaneState(activePane).cwd ?? activePaneNode?.cwd;
          if (cwd) copyText(cwd);
          else notify("The current directory of this pane is not known yet", "info");
        },
      },
      { id: "settings", label: "Open Settings", shortcut: KEYS.settings, category: "Settings", keywords: "preferences font cursor start directory cwd", action: () => setOverlay({ kind: "settings" }) },
      { id: "font-size-up", label: "Increase Font Size", description: `${fontSize}px`, shortcut: KEYS.fontUp, category: "Settings", keywords: "zoom in", action: () => layout.updateFontSize((s) => s + 1) },
      { id: "font-size-down", label: "Decrease Font Size", description: `${fontSize}px`, shortcut: KEYS.fontDown, category: "Settings", keywords: "zoom out", action: () => layout.updateFontSize((s) => s - 1) },
      { id: "font-size-reset", label: "Reset Font Size", shortcut: KEYS.fontReset, category: "Settings", action: () => layout.updateFontSize(DEFAULT_FONT_SIZE) },
      { id: "theme-toggle", label: resolvedTheme === "dark" ? "Switch to Light Theme" : "Switch to Dark Theme", category: "Theme", keywords: "night day mode", action: () => toggleTheme() },
      { id: "theme-dark", label: "Theme: Midnight (Dark)", category: "Theme", action: () => changeTheme("dark") },
      { id: "theme-light", label: "Theme: Daylight (Light)", category: "Theme", action: () => changeTheme("light") },
      { id: "theme-system", label: "Theme: Follow System", category: "Theme", action: () => changeTheme("system") },
    ],
    [
      layout.togglePaneHeaders, layout.addTab, layout.nextTab, layout.prevTab, layout.equalizePanes,
      layout.nextPane, layout.prevPane, layout.firstPane, layout.lastPane, layout.updateFontSize,
      activeTab, activeTabId, activePane, activePaneNode, fontSize, showPaneHeaders, preferences.defaultShell, restartPaneSafe,
      splitActive, openFind, openRenamePrompt, toggleZoomAnimated, movePaneToNewTabAnimated, closePaneSafe, closeTabSafe, closeOtherTabsSafe, copyText, notify, changeTheme, toggleTheme, resolvedTheme,
    ]
  );

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-app">
      <TitleBar
        resolvedTheme={resolvedTheme}
        onToggleTheme={toggleTheme}
        onSettings={() => toggleOverlay({ kind: "settings" })}
        onOverview={() => toggleOverlay({ kind: "overview", mode: "browse", direction: 1 })}
        onPalette={() => toggleOverlay({ kind: "palette" })}
      >
        <TabBar
          tabs={tabs}
          activeTabId={activeTabId}
          closingTabIds={closingTabIds}
          onTabSelect={layout.setActiveTabId}
          onTabClose={closeTabSafe}
          onCloseOthers={closeOtherTabsSafe}
          onTabColor={layout.setTabColor}
          onTabRename={layout.renameTab}
          onTabReorder={layout.reorderTabs}
          onTabAdd={layout.addTab}
          defaultShell={preferences.defaultShell}
          onMenuOpenChange={handleMenuOpenChange}
          onReturnFocus={returnFocus}
        />
      </TitleBar>

      <PaneActionsContext.Provider value={paneActions}>
        <PaneUiContext.Provider value={paneUi}>
          <main className="relative flex-1 overflow-hidden p-1.5">
            <div className="relative h-full w-full">
              {tabs.map((tab) => (
                <TabContent key={tab.id} tab={tab} isActive={tab.id === activeTabId} />
              ))}
            </div>
          </main>
        </PaneUiContext.Provider>
      </PaneActionsContext.Provider>

      <StatusBar
        activePane={activePaneNode}
        zoomed={multiPane && !!activeTab?.zoomed}
        totalPanes={layout.totalPanes}
        maxPanes={MAX_PANES}
        fontSize={fontSize}
        homeDir={homeDir}
        onShowHelp={() => setOverlay({ kind: "help" })}
        onShowOverview={() => setOverlay({ kind: "overview", mode: "browse", direction: 1 })}
        onToggleZoom={() => toggleZoomAnimated()}
        onCopyPath={copyText}
      />

      <PaneOverview
        open={overlay?.kind === "overview"}
        mode={overlay?.kind === "overview" ? overlay.mode : "browse"}
        initialDirection={overlay?.kind === "overview" ? overlay.direction : 1}
        tabs={tabs}
        activeTabId={activeTabId}
        homeDir={homeDir}
        terminalTheme={effectiveTerminalTheme}
        onSelect={handleOverviewSelect}
        onClosePane={(paneId) => closePaneSafe(paneId, false)}
        suspended={confirm !== null}
        onNewTab={() => {
          setOverlay(null);
          layout.addTab();
        }}
        onDismiss={closeOverlay}
      />

      <CommandPalette
        isOpen={overlay?.kind === "palette"}
        onClose={closeOverlay}
        commands={commands}
        goto={{ tabs, homeDir, onSelectTab: layout.setActiveTabId, onFocusPane: layout.focusPane }}
      />
      <ShortcutHelp open={overlay?.kind === "help"} onClose={closeOverlay} />
      <SettingsPanel
        open={overlay?.kind === "settings"}
        onClose={closeOverlay}
        theme={theme}
        onThemeChange={(next) => changeTheme(next)}
        fontFamily={fontFamily}
        onFontFamilyChange={layout.updateFontFamily}
        fontSize={fontSize}
        onFontSizeChange={layout.updateFontSize}
        preferences={preferences}
        onPreferencesChange={layout.updatePreferences}
        onReset={resetTerminalSettings}
        micaSupported={micaSupported === true}
        showPaneHeaders={showPaneHeaders}
        onShowPaneHeadersChange={layout.setShowPaneHeaders}
        startDirectory={layout.appDefaultCwd ?? ""}
        onStartDirectoryChange={layout.updateAppDefaultCwd}
        activePane={activePaneNode}
      />
      <Prompt request={prompt} onClose={closePrompt} />
      <ConfirmDialog request={confirm} onClose={closeConfirm} />
      <FontSizeHud fontSize={fontSize} enabled={isLoaded} />
      <WelcomeCard ready={isLoaded} onShowShortcuts={() => setOverlay({ kind: "help" })} />
      <NotificationOverlay toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

export default App;
