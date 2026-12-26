import { useEffect, useRef } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { paneStateStore } from "../services/PaneStateStore";
import { pasteToTerminal } from "../services/terminalRegistry";
import { quotePath } from "../shells";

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
      const { shell } = paneStateStore.getPaneState(paneId);
      pasteToTerminal(paneId, payload.paths.map((path) => quotePath(path, shell)).join(" "));
    });
    return () => {
      unlisten.then((fn) => fn()).catch(() => {});
    };
  }, []);
}
