import { useEffect, useState } from "react";
import { Effect, getCurrentWindow } from "@tauri-apps/api/window";
import type { WindowMaterial } from "../types";
import type { Theme } from "../ThemeContext";

/** Mica / Mica Alt は Windows 11（UA-CH の platformVersion 13 以上）でのみ使える */
async function supportsMica(): Promise<boolean> {
  if (!/Windows/i.test(navigator.userAgent)) return false;
  const uaData = (navigator as Navigator & {
    userAgentData?: { getHighEntropyValues(hints: string[]): Promise<{ platformVersion?: string }> };
  }).userAgentData;
  try {
    const { platformVersion } = (await uaData?.getHighEntropyValues(["platformVersion"])) ?? {};
    return Number.parseInt(platformVersion?.split(".")[0] ?? "0", 10) >= 13;
  } catch {
    return false;
  }
}

/**
 * ウィンドウ背景の素材（Mica など）を適用する。素材を使う間は `<html data-material>` を立て、
 * CSS 側でタイトルバー・ステータスバー・ペイン間の余白を半透明にする（端末本体は不透明のまま）。
 * Mica の明暗はウィンドウのテーマに従うため、アプリのテーマ設定に合わせて揃える。
 *
 * 戻り値は Mica が使える環境か（判定中は null）。
 */
export function useWindowMaterial(material: WindowMaterial, theme: Theme): boolean | null {
  const [supported, setSupported] = useState<boolean | null>(null);

  useEffect(() => {
    supportsMica().then(setSupported);
  }, []);

  const effective: WindowMaterial = supported ? material : "solid";
  // 素材を使わないときと "system" のときは null（OS に追従）。WebView の prefers-color-scheme も固定されない
  const windowTheme = effective === "solid" || theme === "system" ? null : theme;

  useEffect(() => {
    if (supported === null) return;
    const win = getCurrentWindow();
    const root = document.documentElement;

    if (effective === "solid") {
      delete root.dataset.material;
      win.clearEffects().catch(() => {});
      win.setTheme(windowTheme).catch(() => {});
      return;
    }

    let stale = false;
    root.dataset.material = effective;
    win.setTheme(windowTheme).catch(() => {});
    win
      .setEffects({ effects: [effective === "tabbed" ? Effect.Tabbed : Effect.Mica] })
      .catch(() => {
        // 適用できなければ半透明の CSS も戻す（背景が素通しになるのを防ぐ）。
        // その間に別の素材へ切り替えていたら、そちらの分は消さない
        if (!stale) delete root.dataset.material;
      });
    return () => {
      stale = true;
    };
  }, [effective, windowTheme, supported]);

  return supported;
}
