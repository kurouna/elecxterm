import { forwardRef, ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ButtonHTMLAttributes } from "react";
import { motion, AnimatePresence, useIsPresent } from "framer-motion";
import { PaneStatus } from "../types";
import { shellKind, shellLabel } from "../services/paneInfo";

/** "Ctrl+Shift+K" をキーキャップの並びとして表示する */
export function Kbd({ keys, className = "" }: { keys: string; className?: string }) {
  // "Ctrl+Shift++" のような末尾の + も 1 キーとして扱う
  const parts = keys.split(/\+(?!$)/);
  return (
    <span className={`inline-flex items-center gap-0.5 ${className}`}>
      {parts.map((part, i) => (
        <kbd key={i} className="kbd">
          {part}
        </kbd>
      ))}
    </span>
  );
}

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  label: string;
  /** ツールチップに添えるショートカット */
  shortcut?: string;
  active?: boolean;
  size?: "sm" | "md";
}

/** アイコンのみのボタン。label は aria-label とツールチップの両方に使う */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, shortcut, active, size = "md", className = "", children, ...rest },
  ref
) {
  const dim = size === "sm" ? "h-5 w-5 rounded" : "h-7 w-7 rounded-md";
  return (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      title={shortcut ? `${label} (${shortcut})` : label}
      className={`inline-flex shrink-0 items-center justify-center text-tx-muted transition-colors hover:bg-tx-primary/[0.07] hover:text-tx-primary focus-visible:outline-2 focus-visible:outline-accent ${dim} ${
        active ? "bg-accent-dim text-accent" : ""
      } ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
});

const STATUS_COLOR: Record<PaneStatus, string> = {
  starting: "bg-warning",
  running: "bg-success",
  exited: "bg-tx-muted",
  error: "bg-danger",
};

/** 実行状態を表す小さな点。activity が立っていればアクセント色で強調する */
export function StatusDot({
  status,
  activity,
  className = "",
}: {
  status: PaneStatus;
  activity?: boolean;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${
        activity ? "bg-accent shadow-[0_0_6px_var(--accent)]" : STATUS_COLOR[status]
      } ${className}`}
    />
  );
}

/** シェル種別のバッジ（CMD / PS7 など） */
export function ShellBadge({ shell, className = "" }: { shell?: string; className?: string }) {
  const kind = shellKind(shell);
  const tone =
    kind === "cmd"
      ? "text-tx-secondary border-border-strong"
      : kind === "other"
        ? "text-tx-muted border-border-dim"
        : "text-info border-info/40";
  return (
    <span
      className={`inline-flex h-4 shrink-0 items-center rounded border px-1 font-mono text-[9.5px] font-semibold leading-none tracking-wide ${tone} ${className}`}
    >
      {shellLabel(shell)}
    </span>
  );
}

interface OverlayProps {
  open: boolean;
  onClose: () => void;
  /** ボタンや入力欄の外で Enter を押したとき */
  onEnter?: () => void;
  children: ReactNode;
  align?: "top" | "center";
  label: string;
  /**
   * パネルの最大幅（px）。演出（電源オン・オフ）はこの幅の中だけに掛かる。
   * 幅を決めずに画面幅いっぱいの要素へ掛けると、走査線やビームがウィンドウ全体に出てしまう。
   */
  width: number;
  /** 他のオーバーレイ（概要表示など）の上に重ねたいときに上げる */
  zIndex?: number;
}

/**
 * 開くたびに変わる番号。AnimatePresence の中身の key に使う。
 * key が同じだと、閉じる演出の途中で開き直したときに閉じかけの要素が使い回され、
 * 潰れて見えないまま、フォーカスも前回の選択も初期化されずに残る。
 */
export function useOpenCount(open: boolean): number {
  const [state, setState] = useState({ open, count: 0 });
  if (state.open === open) return state.count;
  const next = { open, count: state.count + (open ? 1 : 0) };
  setState(next);
  return next.count;
}

/**
 * モーダルオーバーレイ（背景の減光 + 中身）。背景のクリックと Esc で閉じ、Tab の移動は中に留める。
 * 開閉の動きとキー操作を揃えるため、パレット・設定・確認などで共有する。
 */
export function Overlay({ open, ...rest }: OverlayProps) {
  const openCount = useOpenCount(open);
  return <AnimatePresence>{open && <OverlaySurface key={openCount} {...rest} />}</AnimatePresence>;
}

/** 開いているオーバーレイ（後ろほど手前）。キーは一番手前のものだけが受ける */
const openOverlays: HTMLElement[] = [];

const FOCUSABLE = ["button:not(:disabled)", "input:not(:disabled)", "a[href]", "[tabindex]"]
  .map((selector) => `${selector}:not([tabindex="-1"])`)
  .join(", ");

function OverlaySurface({
  onClose,
  onEnter,
  children,
  align = "top",
  label,
  width,
  zIndex = 1000,
}: Omit<OverlayProps, "open">) {
  const ref = useRef<HTMLDivElement>(null);
  // 閉じるアニメーション中はキー操作を受け付けない
  const isPresent = useIsPresent();

  // 中の autoFocus が効いていなければ、ダイアログ自身にフォーカスを移す（端末に残すとキーが漏れる）
  useLayoutEffect(() => {
    if (!ref.current?.contains(document.activeElement)) ref.current?.focus();
  }, []);

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!isPresent || !dialog) return;
    openOverlays.push(dialog);
    return () => {
      openOverlays.splice(openOverlays.indexOf(dialog), 1);
      // 上に重なっていたものが閉じたら、下のダイアログへ入力先を戻す
      // （StrictMode の付け直しでは手前が変わらないので、落ち着いてから判断する）
      queueMicrotask(() => {
        const top = openOverlays[openOverlays.length - 1];
        if (top && !top.contains(document.activeElement)) top.focus();
      });
    };
  }, [isPresent]);

  useEffect(() => {
    if (!isPresent) return;
    // 中の部品が先に処理したキー（パレットの Tab など）を尊重するため、バブリングの最後で受ける
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      const dialog = ref.current;
      if (!dialog || openOverlays[openOverlays.length - 1] !== dialog) return;
      const active = document.activeElement;
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "Enter") {
        // 押しっぱなしの Enter で、開いた直後のダイアログが確定されないようにする
        if (e.repeat) e.preventDefault();
        else if (onEnter && !active?.matches("button, input, a")) onEnter();
      } else if (e.key === "Tab") {
        const items = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)];
        const index = items.indexOf(active as HTMLElement);
        const leaving = e.shiftKey ? index <= 0 : index === -1 || index === items.length - 1;
        if (!leaving) return;
        e.preventDefault();
        (items[e.shiftKey ? items.length - 1 : 0] ?? dialog).focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isPresent, onClose, onEnter]);

  return (
    <div
      ref={ref}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      tabIndex={-1}
      style={{ zIndex }}
      className={`fixed inset-0 flex justify-center px-4 outline-none ${
        align === "top" ? "items-start pt-[10vh]" : "items-center"
      }`}
    >
      <motion.div
        className="absolute inset-0 bg-scrim backdrop-blur-[2px]"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.12 }}
        onMouseDown={onClose}
      />
      <motion.div className="relative w-full" style={{ maxWidth: width }} initial={false} exit={CRT_EXIT}>
        {/* 開くときは CRT の電源オン（styles/crt.css）、閉じるときは横線に潰れて消える。
            どちらもパネルの大きさの要素に掛け、画面全体には広げない */}
        <div className="crt-on rounded-xl" style={{ "--crt-duration": "420ms" } as React.CSSProperties}>
          {children}
        </div>
      </motion.div>
    </div>
  );
}

/**
 * CRT の電源オフを framer-motion の exit で表したもの（styles/crt.css の crt-power-off と同じ形）。
 * AnimatePresence で外れる要素はクラスを付け替えられないので、こちらで再生する。
 */
export const CRT_EXIT = {
  scaleY: [1, 0.006, 0.006],
  scaleX: [1, 1, 0],
  opacity: [1, 1, 0],
  filter: ["brightness(1)", "brightness(3.5)", "brightness(6)"],
  transition: { duration: 0.26, times: [0, 0.55, 1], ease: "easeIn" as const },
};
/** CRT_EXIT の途中で戻ってきた要素（key を変えられないもの）を、元の姿に戻す animate の値 */
export const CRT_RESTORE = { scaleX: 1, scaleY: 1, opacity: 1, filter: "brightness(1)", transitionEnd: { filter: "none" } };

/**
 * タブ上端のラインの電源オン／オフ（ラインそのものが CRT の走査線のように振る舞う）。
 * オンは中央から左右に伸び、少し行き過ぎて収まる。オフは中央の光る点に縮んで消える。
 */
export const LINE_ON = {
  initial: { scaleX: 0, scaleY: 1, opacity: 0, filter: "brightness(3)" },
  // LINE_OFF が動かす値はすべて戻す。消える途中で再び表示されると、同じ要素が使い回される
  animate: { scaleX: 1, scaleY: 1, filter: "brightness(1)" },
  transition: { duration: 0.32, ease: [0.34, 1.56, 0.64, 1] as const },
};
export const LINE_OFF = {
  scaleX: [1, 0.06, 0],
  scaleY: [1, 2, 2],
  opacity: [1, 1, 0],
  filter: ["brightness(1)", "brightness(4)", "brightness(6)"],
  transition: { duration: 0.26, times: [0, 0.6, 1], ease: "easeIn" as const },
};

/** タブのチップを閉じるとき: 先にラインが縮み始めてから、チップ全体が横線に潰れる */
export const TAB_EXIT = { ...CRT_EXIT, transition: { ...CRT_EXIT.transition, delay: 0.1 } };

/** ダイアログ下端の「取り消し / 実行」。実行ボタンの既定のキーは Enter */
export function DialogFooter({
  confirmLabel,
  onConfirm,
  onCancel,
  danger,
  autoFocus,
}: {
  confirmLabel: ReactNode;
  onConfirm: () => void;
  onCancel: () => void;
  danger?: boolean;
  autoFocus?: boolean;
}) {
  return (
    <div className="flex items-center justify-end gap-2 border-t border-border-dim bg-bg-surface/50 px-5 py-2.5">
      <button
        type="button"
        onClick={onCancel}
        className="flex items-center gap-1.5 rounded-md px-3 py-1 text-[12.5px] text-tx-secondary hover:bg-tx-primary/[0.07] focus-visible:outline-2 focus-visible:outline-accent"
      >
        Cancel <Kbd keys="Esc" className="opacity-60" />
      </button>
      <button
        type="button"
        autoFocus={autoFocus}
        onClick={onConfirm}
        className={`flex items-center gap-1.5 rounded-md px-3 py-1 text-[12.5px] font-medium hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${
          danger ? "bg-danger text-danger-contrast" : "bg-accent text-accent-contrast"
        }`}
      >
        {confirmLabel} <Kbd keys="Enter" className="opacity-80" />
      </button>
    </div>
  );
}

/** パネル共通の枠（ガラス調の背景・境界線・影） */
export const PANEL_CLASS =
  "mx-auto overflow-hidden rounded-xl glass backdrop-blur-2xl";
