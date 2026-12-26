import { useCallback, useState, useEffect, useRef, useLayoutEffect } from "react";
import { createPortal } from "react-dom";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { motion, AnimatePresence, Reorder } from "framer-motion";
import { Bell, ChevronDown, LayoutGrid, Maximize2, Pencil, Plus, RotateCcw, Terminal, X, XSquare } from "lucide-react";
import { Tab, TabColor, TAB_COLORS } from "../types";
import { colorSwatch, tabAccent } from "../tabColors";
import { useAllPaneStates } from "../hooks/usePaneState";
import { collectPaneIds, tabTitle } from "../services/paneInfo";
import { PaneVolatileState } from "../services/PaneStateStore";
import { KEYS } from "../keymap";
import { DEFAULT_SHELL, shellChoices } from "../shells";
import { CRT_EXIT, IconButton, Kbd, LINE_OFF, LINE_ON, TAB_EXIT, useOpenCount } from "./ui";

interface TabBarProps {
  tabs: Tab[];
  activeTabId: string;
  onTabSelect: (id: string) => void;
  onTabClose: (id: string) => void;
  onCloseOthers: (id: string) => void;
  onTabColor: (id: string, color: TabColor | undefined) => void;
  onTabRename: (id: string, newName: string) => void;
  onTabReorder: (tabs: Tab[]) => void;
  onTabAdd: (shell?: string) => void;
  defaultShell: string;
  /** メニューを開閉したとき（開いている間は端末へフォーカスを移さない） */
  onMenuOpenChange: (open: boolean) => void;
  /** 入力先を端末へ戻してよくなったとき */
  onReturnFocus: () => void;
  /** 閉じる演出中のタブ（上端のラインを先に消す） */
  closingTabIds: ReadonlySet<string>;
}

interface MenuState {
  x: number;
  y: number;
  tabId?: string;
  kind: "tab" | "new";
}

/** タブに属するペインの状態をまとめる（未読出力・ベル・実行中の数） */
function summarize(tab: Tab, states: Record<string, PaneVolatileState>) {
  const ids = collectPaneIds(tab.layout);
  let activity = false;
  let bell = false;
  let failed = false;
  for (const id of ids) {
    const s = states[id];
    if (!s) continue;
    activity ||= s.activity;
    bell ||= s.bell;
    failed ||= s.status === "error";
  }
  return { count: ids.length, activity, bell, failed };
}

export function TabBar({
  tabs,
  activeTabId,
  closingTabIds,
  onTabSelect,
  onTabClose,
  onCloseOthers,
  onTabColor,
  onTabRename,
  onTabReorder,
  onTabAdd,
  defaultShell,
  onMenuOpenChange,
  onReturnFocus,
}: TabBarProps) {
  const states = useAllPaneStates();
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [renameId, setRenameId] = useState<string | null>(null);
  const [tempName, setTempName] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // Escape でキャンセルした直後の blur で確定してしまわないためのフラグ
  const cancelRenameRef = useRef(false);
  /** 名前変更を始めたときの表示名。自動命名のタブをそのまま確定しても命名扱いにしないために覚える */
  const renameStartRef = useRef("");
  /**
   * タブが 1 つだけのときは、タブをつかんでウィンドウを動かせるようにする（Chrome と同じ）。
   * 押した瞬間ではなく少し動かしてから移動を始めることで、クリック・ダブルクリック
   * （選択・名前変更）はそのまま使える。
   */
  const windowDragRef = useRef<{ x: number; y: number } | null>(null);
  /**
   * 描画済みのタブ。初めて描くタブ（新しく開いた・起動直後）は、チップ自体の電源オン
   * （横線から開く）が終わる頃にラインを伸ばし始める。同時に始めると、開ききる前の
   * 細いチップに隠れてラインの演出が見えないため。
   */
  const seenTabsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    seenTabsRef.current = new Set(tabs.map((t) => t.id));
  }, [tabs]);
  /**
   * 電源オンの演出を終えたタブ。終えたタブからは crt-on を外す。並べ替えで React が DOM ノードを
   * 付け直すと CSS アニメーションが最初から再生され、縦に潰れた途中の大きさを framer-motion が
   * レイアウトとして測ってしまい、タブが上下にずれたまま残るため。
   */
  const [poweredTabs, setPoweredTabs] = useState<ReadonlySet<string>>(() => new Set());
  const powerOnDone = (tabId: string) => (e: React.AnimationEvent) => {
    if (e.target !== e.currentTarget || e.animationName !== "crt-power-on") return;
    // 閉じたタブの分は残さない
    setPoweredTabs((prev) => new Set(tabs.map((t) => t.id).filter((id) => id === tabId || prev.has(id))));
  };
  const singleTab = tabs.length === 1;

  const startRename = (tab: Tab, states: Record<string, PaneVolatileState>) => {
    const title = tabTitle(tab, states);
    cancelRenameRef.current = false;
    renameStartRef.current = title;
    setRenameId(tab.id);
    setTempName(title);
    setMenu(null);
  };

  const finishRename = () => {
    const tab = tabs.find((t) => t.id === renameId);
    const name = tempName.trim();
    // 自動命名のタブを表示名のまま確定しただけなら、空の名前（＝自動命名）で確定して
    // アクティブペインへの追従を続ける（入力中に表示名が変わっていても、今の表示名と同じなら同様）
    const unchanged =
      !!tab && !tab.renamed && (name === renameStartRef.current.trim() || name === tabTitle(tab, states).trim());
    if (tab && !cancelRenameRef.current && name) onTabRename(tab.id, unchanged ? "" : tempName);
    cancelRenameRef.current = false;
    setRenameId(null);
    onReturnFocus();
  };

  // アクティブタブを常に見える位置へ
  useEffect(() => {
    scrollRef.current
      ?.querySelector(`[data-tab-id="${CSS.escape(activeTabId)}"]`)
      ?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
  }, [activeTabId]);

  // メニューが画面外にはみ出さないよう位置を補正する
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el || !menu) return;
    // transform（電源オン中の縮小）を含まないレイアウト上の大きさで測る
    const x = Math.min(menu.x, window.innerWidth - el.offsetWidth - 8);
    const y = Math.min(menu.y, window.innerHeight - el.offsetHeight - 8);
    if (x !== menu.x || y !== menu.y) setMenu({ ...menu, x: Math.max(8, x), y: Math.max(8, y) });
  }, [menu]);

  const menuTab = menu?.tabId ? tabs.find((t) => t.id === menu.tabId) : undefined;
  /** 対象のタブが無くなったメニューは出さない（背景だけが残って操作できなくなる） */
  const menuOpen = menu !== null && (menu.kind === "new" || menuTab !== undefined);
  const menuCount = useOpenCount(menuOpen);
  // 閉じかけのメニューが後から消えるとき、開き直したメニューの参照まで消さない
  const attachMenu = useCallback((el: HTMLDivElement | null) => {
    menuRef.current = el;
    return () => {
      if (menuRef.current === el) menuRef.current = null;
    };
  }, []);
  useEffect(() => {
    if (menu && !menuOpen) setMenu(null);
  }, [menu, menuOpen]);

  // メニューのキー操作: 開いたら先頭の項目を選び、上下で移動、Enter で実行、Esc / Tab で閉じる。
  // 横に並んだ項目（色）は上下では 1 行として通り過ぎ、左右でその中を動く
  useEffect(() => {
    if (!menuOpen) return;
    onMenuOpenChange(true);
    const buttons = (root: Element | null | undefined) => [
      ...(root?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? []),
    ];
    const rowOf = (el: Element | null | undefined) => el?.closest("[data-menu-row]");
    const rows = () => buttons(menuRef.current).filter((el) => !rowOf(el) || buttons(rowOf(el))[0] === el);
    rows()[0]?.focus();
    const onKey = (e: KeyboardEvent) => {
      const active = document.activeElement as HTMLElement;
      const row = buttons(rowOf(active));
      const list = rows();
      const step = (items: HTMLElement[], from: HTMLElement, delta: number) => {
        const index = items.indexOf(from);
        items[index === -1 ? 0 : (index + delta + items.length) % items.length]?.focus();
      };
      if (e.key === "Escape" || e.key === "Tab") setMenu(null);
      else if (e.key === "ArrowDown") step(list, row[0] ?? active, 1);
      else if (e.key === "ArrowUp") step(list, row[0] ?? active, -1);
      else if (e.key === "ArrowRight") step(row, active, 1);
      else if (e.key === "ArrowLeft") step(row, active, -1);
      else if (e.key === "Home") list[0]?.focus();
      else if (e.key === "End") list[list.length - 1]?.focus();
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      onMenuOpenChange(false);
    };
  }, [menuOpen, onMenuOpenChange]);

  const handleWheel = (e: React.WheelEvent) => {
    if (scrollRef.current) scrollRef.current.scrollLeft += e.deltaY + e.deltaX;
  };

  /** タブにフォーカスがあるときのキー: 左右・Home・End で隣のタブへフォーカスを移し、Enter・Space で開く */
  const handleTabKeyDown = (e: React.KeyboardEvent, tab: Tab, index: number) => {
    if (e.target !== e.currentTarget || e.ctrlKey || e.altKey || e.shiftKey || e.metaKey) return;
    const target = {
      ArrowLeft: (index - 1 + tabs.length) % tabs.length,
      ArrowRight: (index + 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    }[e.key];
    if (target !== undefined) {
      e.preventDefault();
      scrollRef.current?.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(tabs[target].id)}"]`)?.focus();
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onTabSelect(tab.id);
      onReturnFocus();
    }
  };

  return (
    <div data-tauri-drag-region className="flex h-full min-w-0 flex-1 items-end">
      <Reorder.Group
        as="div"
        axis="x"
        values={tabs}
        onReorder={onTabReorder}
        ref={scrollRef}
        onWheel={handleWheel}
        layoutScroll
        role="tablist"
        aria-label="Tabs"
        data-tauri-drag-region
        className="no-scrollbar flex h-full min-w-0 items-end gap-0.5 overflow-x-auto"
      >
        <AnimatePresence initial={false} mode="popLayout">
          {tabs.map((tab, index) => {
            const isActive = activeTabId === tab.id;
            const isRenaming = renameId === tab.id;
            const info = summarize(tab, states);
            const title = tabTitle(tab, states);
            const isNewTab = !seenTabsRef.current.has(tab.id);

            return (
              <Reorder.Item
                as="div"
                value={tab}
                key={tab.id}
                data-tab-id={tab.id}
                role="tab"
                aria-selected={isActive}
                tabIndex={isActive ? 0 : -1}
                layout="position"
                dragListener={!isRenaming && !singleTab}
                // 開いたタブは電源オン（CSS）、閉じたタブは横線に潰れる。並べ替えは framer のレイアウト
                initial={false}
                exit={TAB_EXIT}
                transition={{ type: "spring", damping: 32, stiffness: 520 }}
                style={{ "--crt-duration": "380ms" } as React.CSSProperties}
                whileDrag={{ zIndex: 50, cursor: "grabbing" }}
                onPointerDown={(e: React.PointerEvent) => {
                  if (e.button !== 0 || isRenaming) return;
                  onTabSelect(tab.id);
                  windowDragRef.current = singleTab ? { x: e.clientX, y: e.clientY } : null;
                }}
                onPointerMove={(e: React.PointerEvent) => {
                  const start = windowDragRef.current;
                  if (!start || (e.buttons & 1) === 0) return;
                  if (Math.hypot(e.clientX - start.x, e.clientY - start.y) < 4) return;
                  windowDragRef.current = null;
                  getCurrentWindow().startDragging().catch(() => {});
                }}
                onPointerUp={() => {
                  windowDragRef.current = null;
                }}
                onAuxClick={(e: React.MouseEvent) => {
                  // 中クリックで閉じる（ブラウザ・Windows Terminal と同じ）
                  if (e.button === 1) {
                    e.preventDefault();
                    onTabClose(tab.id);
                  }
                }}
                onAnimationEnd={powerOnDone(tab.id)}
                onDoubleClick={() => startRename(tab, states)}
                onKeyDown={(e: React.KeyboardEvent) => handleTabKeyDown(e, tab, index)}
                onContextMenu={(e: React.MouseEvent) => {
                  e.preventDefault();
                  setMenu({ x: e.clientX, y: e.clientY, tabId: tab.id, kind: "tab" });
                }}
                title={`${title}${info.count > 1 ? ` · ${info.count} panes` : ""}${index < 9 ? ` · Ctrl+Alt+${index + 1}` : ""}`}
                className={`titlebar-no-drag group ${poweredTabs.has(tab.id) ? "" : "crt-on"} @container relative flex h-[32px] w-[200px] min-w-[84px] shrink select-none items-center gap-2 rounded-t-lg px-3 text-[12px] outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent ${
                  isActive
                    ? "bg-tab-active text-tx-primary"
                    : "text-tx-muted hover:bg-tx-primary/[0.05] hover:text-tx-secondary"
                }`}
              >
                {/* 上端のライン（アクティブなタブ、または色付きのタブ）。アクティブが移るとき・
                    タブを閉じるときは中央の点に縮んで消え、新しくアクティブになったタブでは中央から伸びる。
                    新しく開いたタブ（チップのマウント時）も中央から伸ばす。
                    propagate でチップ自体が閉じるときもラインの消える演出を再生する */}
                <AnimatePresence propagate>
                  {(isActive || tab.color) && !closingTabIds.has(tab.id) && (
                    <motion.span
                      key={isActive ? "active" : "color"}
                      data-tab-line
                      className="pointer-events-none absolute inset-x-3 top-0 h-[2px] rounded-b-full"
                      style={{ background: tab.color ? tabAccent(tab, index) : "var(--accent)" }}
                      initial={LINE_ON.initial}
                      animate={{ ...LINE_ON.animate, opacity: isActive ? 1 : 0.6 }}
                      exit={LINE_OFF}
                      transition={isNewTab ? { ...LINE_ON.transition, delay: 0.2 } : LINE_ON.transition}
                    />
                  )}
                </AnimatePresence>

                {/* 状態アイコン: ベル > 未読出力 > 通常 */}
                {info.bell && !isActive ? (
                  <Bell size={12} className="shrink-0 text-warning" aria-label="Bell" />
                ) : info.activity && !isActive ? (
                  <span className="relative flex h-3 w-3 shrink-0 items-center justify-center" aria-label="New output">
                    <span className="absolute h-2 w-2 animate-ping rounded-full bg-accent/50" />
                    <span className="h-1.5 w-1.5 rounded-full bg-accent" />
                  </span>
                ) : (
                  <Terminal
                    size={12}
                    strokeWidth={2.4}
                    className={`shrink-0 ${info.failed ? "text-danger" : isActive ? "text-accent" : "text-tx-muted/70"}`}
                  />
                )}

                {isRenaming ? (
                  <input
                    autoFocus
                    value={tempName}
                    onFocus={(e) => e.currentTarget.select()}
                    onChange={(e) => setTempName(e.target.value)}
                    // 文字を選ぶ・貼り付けるための操作を、タブへの操作（名前変更・閉じる・メニュー）にしない
                    onPointerDown={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => e.stopPropagation()}
                    onAuxClick={(e) => e.stopPropagation()}
                    onContextMenu={(e) => e.stopPropagation()}
                    onKeyDown={(e) => {
                      // IME 変換確定の Enter で確定させない（日本語入力での誤確定防止）
                      if (e.nativeEvent.isComposing) return;
                      if (e.key === "Enter") e.currentTarget.blur();
                      if (e.key === "Escape") {
                        cancelRenameRef.current = true;
                        e.currentTarget.blur();
                      }
                    }}
                    onBlur={finishRename}
                    aria-label="Tab name"
                    className="min-w-0 flex-1 rounded bg-bg-surface px-1 text-[12px] text-tx-primary outline-none ring-1 ring-accent"
                  />
                ) : (
                  <span className={`min-w-0 flex-1 truncate ${tab.renamed ? "font-medium" : ""}`}>{title}</span>
                )}

                {!isRenaming && tab.zoomed && (
                  <Maximize2 size={11} className="shrink-0 text-accent @max-[150px]:hidden" aria-label="Zoomed" />
                )}
                {!isRenaming && info.count > 1 && (
                  <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-tx-primary/[0.06] px-1 font-mono text-[10px] text-tx-muted @max-[150px]:hidden">
                    <LayoutGrid size={9} />
                    {info.count}
                  </span>
                )}

                {!isRenaming && (
                  <button
                    type="button"
                    aria-label={`Close ${title}`}
                    onPointerDown={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      onTabClose(tab.id);
                    }}
                    className={`-mr-1 flex h-5 w-5 shrink-0 items-center justify-center rounded transition-opacity hover:bg-tx-primary/10 hover:text-tx-primary ${
                      isActive
                        ? "opacity-60 hover:opacity-100"
                        : // 細いタブではホバー時だけ場所を取り、タイトルの幅を確保する（Chrome と同じ）
                          "opacity-0 focus-visible:opacity-100 group-hover:opacity-60 @max-[120px]:hidden @max-[120px]:group-hover:flex"
                    }`}
                  >
                    <X size={12} />
                  </button>
                )}
              </Reorder.Item>
            );
          })}
        </AnimatePresence>
      </Reorder.Group>

      {/* 新規タブ（+）とシェル選択（▾）。Windows Terminal と同じ分割ボタン */}
      <div className="titlebar-no-drag mb-[3px] ml-1 flex shrink-0 items-center rounded-md">
        <IconButton label="New tab" shortcut={KEYS.newTab} onClick={() => onTabAdd()}>
          <Plus size={15} />
        </IconButton>
        <IconButton
          label="New tab with shell…"
          className="!w-5"
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            setMenu({ x: rect.left, y: rect.bottom + 4, kind: "new" });
          }}
        >
          <ChevronDown size={13} />
        </IconButton>
      </div>

      {/* メニューは body 直下へ出す。タイトルバーは起動演出（opacity）で独自の重ね合わせ
          コンテキストになるため、中に置くと z-index がタイトルバー内でしか効かず、
          後から描かれるペイン（xterm の canvas など）の下に隠れてしまう */}
      {createPortal(
        <>
          {/* 外側を押すと閉じる。閉じる演出の間まで残すと、その間の操作を飲み込む */}
          {menuOpen && (
            <div
              className="fixed inset-0 z-[900]"
              onPointerDown={() => setMenu(null)}
              onContextMenu={(e) => {
                e.preventDefault();
                setMenu(null);
              }}
            />
          )}
          <AnimatePresence>
            {menu && menuOpen && (
              <motion.div
                key={menuCount}
                ref={attachMenu}
                role="menu"
                initial={false}
                exit={CRT_EXIT}
                style={{ top: menu.y, left: menu.x, "--crt-duration": "260ms" } as React.CSSProperties}
                className="crt-on titlebar-no-drag fixed z-[901] w-72 overflow-hidden rounded-lg glass p-1 backdrop-blur-2xl"
              >
                {menu.kind === "new" ? (
                  shellChoices(defaultShell).map(({ id, shell, label, shortcut }) => (
                    <MenuItem
                      key={id}
                      icon={<Terminal size={13} className={shell === DEFAULT_SHELL ? "" : "text-info"} />}
                      label={label}
                      hint={shortcut}
                      onClick={() => { onTabAdd(shell); setMenu(null); }}
                    />
                  ))
                ) : (
                  menuTab && (
                    <>
                      <MenuItem icon={<Pencil size={13} />} label="Rename" hint="Double-click" onClick={() => startRename(menuTab, states)} />
                      {menuTab.renamed && (
                        <MenuItem
                          icon={<RotateCcw size={13} />}
                          label="Use automatic name"
                          onClick={() => { onTabRename(menuTab.id, ""); setMenu(null); }}
                        />
                      )}
                      <div className="mx-1 my-1 border-t border-border-dim" />
                      <div className="px-2 pb-1 pt-0.5 text-[10.5px] text-tx-muted">Tab color</div>
                      <div data-menu-row role="group" aria-label="Tab color" className="flex items-center gap-1.5 px-2 pb-1.5">
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={!menuTab.color}
                          aria-label="Automatic color"
                          title="Automatic"
                          onClick={() => { onTabColor(menuTab.id, undefined); setMenu(null); }}
                          className={`flex h-4 w-4 items-center justify-center rounded-full border border-border-strong text-tx-muted ${
                            !menuTab.color ? "ring-2 ring-accent ring-offset-1 ring-offset-bg-elevated" : ""
                          }`}
                        >
                          <X size={9} />
                        </button>
                        {TAB_COLORS.map((color) => (
                          <button
                            key={color}
                            type="button"
                            role="menuitemradio"
                            aria-checked={menuTab.color === color}
                            aria-label={`${color} tab color`}
                            title={color}
                            onClick={() => { onTabColor(menuTab.id, color); setMenu(null); }}
                            className={`h-4 w-4 rounded-full transition-transform hover:scale-125 ${
                              menuTab.color === color ? "ring-2 ring-tx-primary ring-offset-1 ring-offset-bg-elevated" : ""
                            }`}
                            style={{ background: colorSwatch(color) }}
                          />
                        ))}
                      </div>
                      <div className="mx-1 my-1 border-t border-border-dim" />
                      <MenuItem
                        icon={<XSquare size={13} />}
                        label="Close other tabs"
                        disabled={tabs.length < 2}
                        onClick={() => { onCloseOthers(menuTab.id); setMenu(null); }}
                      />
                      <MenuItem
                        icon={<X size={13} />}
                        label="Close tab"
                        hint="Middle-click"
                        danger
                        onClick={() => { onTabClose(menuTab.id); setMenu(null); }}
                      />
                    </>
                  )
                )}
              </motion.div>
            )}
          </AnimatePresence>
        </>,
        document.body,
      )}
    </div>
  );
}

function MenuItem({
  icon,
  label,
  hint,
  danger,
  disabled,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      className={`flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-[12px] text-tx-secondary transition-colors disabled:opacity-40 ${
        danger
          ? "hover:bg-danger hover:text-danger-contrast focus-visible:bg-danger focus-visible:text-danger-contrast"
          : "hover:bg-accent hover:text-accent-contrast focus-visible:bg-accent focus-visible:text-accent-contrast"
      }`}
    >
      <span className="opacity-70">{icon}</span>
      <span className="flex-1 whitespace-nowrap">{label}</span>
      {hint && (hint.includes("+") ? <Kbd keys={hint} className="opacity-60" /> : <span className="text-[10.5px] opacity-50">{hint}</span>)}
    </button>
  );
}
