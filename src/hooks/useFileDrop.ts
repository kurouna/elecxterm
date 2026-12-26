import { useEffect, useRef } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { pasteToTerminal } from "../services/terminalRegistry";

/** 空白やシェルの特殊文字を含むパスだけを引用符で囲む */
function quotePath(path: string): string {
  return /[\s&()^;,='`]/.test(path) ? `"${path}"` : path;
}

/** ファイルを落としたペインに、そのパスを入力する（Windows Terminal と同じ） */
export function useFileDrop({ enabled, focusPane }: { enabled: boolean; focusPane: (paneId: string) => void }) {
  const ref = useRef({ enabled, focusPane });
  ref.current = { enabled, focusPane };

  useEffect(() => {
    const unlisten = getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (payload.type !== "drop" || !ref.current.enabled || payload.paths.length === 0) return;
      // 位置は物理ピクセルで届く
      const { x, y } = payload.position;
      const pane = document
        .elementFromPoint(x / window.devicePixelRatio, y / window.devicePixelRatio)
        ?.closest<HTMLElement>(".pane[data-pane-id]");
      const paneId = pane?.dataset.paneId;
      if (!paneId) return;
      ref.current.focusPane(paneId);
      pasteToTerminal(paneId, payload.paths.map(quotePath).join(" "));
    });
    return () => {
      unlisten.then((fn) => fn()).catch(() => {});
    };
  }, []);
}
