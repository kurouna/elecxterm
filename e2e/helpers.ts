import { expect, Page } from "@playwright/test";
import type { Terminal } from "@xterm/xterm";

/**
 * e2e テストの共通操作。ブラウザでは src/dev/mockTauri.ts が IPC をモックし、
 * `window.__ELECXTERM_MOCK__` から「生きている PTY」と IPC 履歴を参照できる。
 */

type MockHooks = {
  livePtys: () => string[];
  log: { cmd: string; id?: string; shell?: string; size?: string }[];
  /** PTY へ書き込まれた入力（win32-input-mode の列もそのまま） */
  inputs: { id: string; data: string }[];
  /** ウィンドウを閉じる・URL を開くといった、アプリの外への操作 */
  appLog: { cmd: string; url?: string; title?: string }[];
  /** ウィンドウの見た目（素材・テーマ）を変える呼び出し */
  windowLog: string[];
  delays: { start: number; store: { key: string; ms: number } | null; failStart: boolean };
  raw: (id: string, text: string) => void;
  flow: (id: string) => { bytes: number; acked: number };
  emit: (event: string, payload?: unknown) => Promise<void>;
};

declare global {
  interface Window {
    __ELECXTERM_MOCK__: MockHooks;
    /** 開発ビルドで terminalRegistry が公開する（画面の文字の読み取り用） */
    __ELECXTERM_REGISTRY__: { getTerminalSnapshot: (paneId: string, maxLines: number) => string[];
      getTerminal: (paneId: string) => Terminal;
      paneStateIds: () => string[];
    };
  }
}

/** まっさらな状態でアプリを開き、最初のシェルが起動するまで待つ */
export async function openApp(page: Page) {
  await page.addInitScript(() => {
    // 初回起動のウェルカムカードはテストの邪魔になるので出さない
    localStorage.setItem("elecxterm-welcomed", "1");
  });
  await page.goto("/");
  await expect(tabs(page)).toHaveCount(1);
  await expect(visiblePanes(page)).toHaveCount(1);
  await expectFocusedPane(page, await paneIds(page).then((ids) => ids[0]));
}

export const tabs = (page: Page) => page.locator('[role="tab"]');

/** アクティブなタブに表示されているペイン */
export const visiblePanes = (page: Page) => page.locator('[aria-hidden="false"] .pane[data-pane-id]');

/** 全タブのペイン ID（DOM 上の表示順） */
export function allPaneIds(page: Page): Promise<string[]> {
  return page.locator(".pane[data-pane-id]").evaluateAll((els) => els.map((e) => e.getAttribute("data-pane-id")!));
}

/** アクティブなタブのペイン ID（表示順） */
export function paneIds(page: Page): Promise<string[]> {
  return visiblePanes(page).evaluateAll((els) => els.map((e) => e.getAttribute("data-pane-id")!));
}

export function livePtys(page: Page): Promise<string[]> {
  return page.evaluate(() => window.__ELECXTERM_MOCK__.livePtys());
}

export function ptyLog(page: Page) {
  return page.evaluate(() => [...window.__ELECXTERM_MOCK__.log]);
}

/** ペインの PTY へ書き込まれた入力を、書き込まれた順につないだもの */
export function ptyInput(page: Page, paneId: string): Promise<string> {
  return page.evaluate(
    (id) => window.__ELECXTERM_MOCK__.inputs.filter((i) => i.id === id).map((i) => i.data).join(""),
    paneId
  );
}

/** 保存されている設定の 1 項目。保存は少し遅れるので、読み直す前に expect.poll で待つ */
export const stored = (page: Page, key: string) =>
  page.evaluate((k) => JSON.parse(localStorage.getItem("elecxterm-mock-store") ?? "{}")[k], key);

/** キーボードフォーカスを持っているペイン */
export function focusedPaneId(page: Page): Promise<string | null> {
  return page.evaluate(() => document.activeElement?.closest(".pane")?.getAttribute("data-pane-id") ?? null);
}

export async function expectFocusedPane(page: Page, paneId: string | undefined) {
  expect(paneId).toBeTruthy();
  await expect.poll(() => focusedPaneId(page)).toBe(paneId);
}

/** ペインの端末に表示されている末尾のテキスト */
export function screenText(page: Page, paneId: string): Promise<string> {
  return page.evaluate((id) => window.__ELECXTERM_REGISTRY__.getTerminalSnapshot(id, 200).join("\n"), paneId);
}

/** シェルのプロンプトが出るまで待つ（疑似シェルの起動完了） */
export async function waitForPrompt(page: Page, paneId: string) {
  await expect.poll(() => screenText(page, paneId)).toMatch(/>\s*$/);
}

/**
 * 電源オンなどの演出が終わって、座標が動かなくなるまで待つ。混んでいると演出は数百 ms 遅れて
 * 始まるので、固定の時間では足りないことがある。始まる前に抜けないよう、しばらく静かなことを確かめる
 */
export async function settled(page: Page) {
  await page.waitForFunction(() => {
    const w = window as unknown as { quietSince?: number };
    const moving =
      document.querySelector(".pane.crt-on, .pane.crt-off") !== null ||
      document.getAnimations().some((a) => a.playState === "running" && a.effect?.getComputedTiming().endTime !== Infinity);
    if (moving || w.quietSince === undefined) w.quietSince = performance.now();
    if (performance.now() - w.quietSince < 200) return false;
    delete w.quietSince;
    return true;
  }, undefined, { polling: "raf" });
}

/** シェルの出力として任意の文字列を流す（描画されるまで少し待つ） */
export async function shellOutput(page: Page, paneId: string, text: string) {
  await page.evaluate(([id, t]) => window.__ELECXTERM_MOCK__.raw(id, t), [paneId, text]);
  await page.waitForTimeout(150);
}

/** パレットで検索して先頭の項目を実行する */
export async function runPalette(page: Page, query: string) {
  await page.keyboard.press("Control+Shift+K");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await palette.getByRole("combobox").fill(query);
  await page.keyboard.press("Enter");
  await expect(palette).toHaveCount(0);
}

/** フォーカス中の端末へコマンドを打って Enter */
export async function runCommand(page: Page, command: string) {
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
}

/**
 * PTY のリークが無いこと: 生きている PTY と画面上のペインが 1 対 1 に対応する。
 * （閉じたペイン・タブのシェルが残っていれば、ここで検出される）
 */
export async function expectNoLeakedShells(page: Page) {
  await expect(async () => {
    const [live, panes] = await Promise.all([livePtys(page), allPaneIds(page)]);
    expect([...live].sort()).toEqual([...panes].sort());
  }).toPass({ timeout: 5_000 });
}
