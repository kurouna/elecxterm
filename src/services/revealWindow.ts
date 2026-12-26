import { getCurrentWindow } from "@tauri-apps/api/window";

/** 起動中は隠しているページとウィンドウを見せる（index.html / tauri.conf.json） */
export function revealWindow() {
  document.documentElement.style.visibility = "visible";
  getCurrentWindow().show().catch(() => {});
}
