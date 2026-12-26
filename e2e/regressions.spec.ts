import { expect, Page, test } from "@playwright/test";
import {
  expectFocusedPane,
  expectNoLeakedShells,
  openApp,
  paneIds,
  ptyInput,
  ptyLog,
  runCommand,
  runPalette,
  screenText,
  shellOutput,
  stored,
  tabs,
  visiblePanes,
  waitForPrompt,
} from "./helpers";

/** 一度見つかった不具合が戻ってこないことを確かめる */

let pane: string;

test.beforeEach(async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await openApp(page);
  [pane] = await paneIds(page);
  await waitForPrompt(page, pane);
  // 電源オンの演出中は座標がずれるので、終わるのを待つ
  await page.waitForTimeout(600);
});

const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());
const setClipboard = (page: Page, text: string) => page.evaluate((t) => navigator.clipboard.writeText(t), text);
const appLog = (page: Page) => page.evaluate(() => [...window.__ELECXTERM_MOCK__.appLog]);
const dialog = (page: Page, name: string) => page.getByRole("dialog", { name });
const paneWidths = (page: Page) =>
  visiblePanes(page).evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().width)));

/** 起動できた PTY のシェルを、起動した順に返す */
const startedShells = async (page: Page) =>
  (await ptyLog(page)).filter((e) => e.cmd === "create_pty").map((e) => e.shell);

/** 端末のセルの中央の座標 */
function cell(page: Page, paneId: string, col: number, row: number) {
  return page.evaluate(
    ([id, c, r]) => {
      const t = window.__ELECXTERM_REGISTRY__.getTerminal(id as string);
      const rect = t.element!.querySelector(".xterm-screen")!.getBoundingClientRect();
      return {
        x: rect.x + (rect.width / t.cols) * ((c as number) + 0.5),
        y: rect.y + (rect.height / t.rows) * ((r as number) + 0.5),
      };
    },
    [paneId, col, row] as const
  );
}

async function split(page: Page) {
  const before = await visiblePanes(page).count();
  await page.keyboard.press("Control+Shift+D");
  await expect(visiblePanes(page)).toHaveCount(before + 1);
  const ids = await paneIds(page);
  await waitForPrompt(page, ids[ids.length - 1]);
  await page.waitForTimeout(700);
  return ids;
}

test.describe("terminal", () => {
  test("growing a pane keeps every line of the scrollback", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 500 });
    await page.waitForTimeout(400);
    const rows = await page.evaluate((id) => window.__ELECXTERM_REGISTRY__.getTerminal(id).rows, pane);
    const total = rows * 3;
    const lines = Array.from({ length: total }, (_, i) => `row-${i + 1}.`);
    await shellOutput(page, pane, `\x1b[2J\x1b[3J\x1b[H${lines.join("\r\n")}`);

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(400);
    // 本物の ConPTY は、自分の画面（広げる前に見えていた行）を左上から描き直してくる
    const repaint = lines.slice(-rows).map((l) => `${l}\x1b[K`).join("\r\n");
    await shellOutput(page, pane, `\x1b[H${repaint}\x1b[J`);

    const text = await page.evaluate(
      (id) => window.__ELECXTERM_REGISTRY__.getTerminalSnapshot(id, 1000).join("\n"),
      pane
    );
    expect(lines.filter((l) => !text.includes(l))).toEqual([]);
  });

  test("the PTY is told each size once", async ({ page }) => {
    // 起動を待つ間に大きさが変わる場合も含めて、同じ大きさを続けて送らない（送ると画面全体が描き直される）
    await page.keyboard.press("Control+Shift+D");
    await page.keyboard.press("Control+Shift+D");
    await expect(visiblePanes(page)).toHaveCount(3);
    await page.waitForTimeout(600);
    const sizes = new Map<string, string[]>();
    for (const e of await ptyLog(page)) if (e.id && e.size) sizes.set(e.id, [...(sizes.get(e.id) ?? []), e.size]);
    expect(sizes.size).toBe(3);
    for (const list of sizes.values()) expect(list.filter((s, i) => s === list[i - 1])).toEqual([]);
  });

  test("emoji take two cells, as ConPTY counts them", async ({ page }) => {
    for (const ch of ["🚀", "✅", "あ"]) {
      await shellOutput(page, pane, `\r\n${ch}`);
      const x = await page.evaluate((id) => window.__ELECXTERM_REGISTRY__.getTerminal(id).buffer.active.cursorX, pane);
      expect(x, ch).toBe(2);
    }
  });

  test("restarting the shell clears the modes a full-screen program left on", async ({ page }) => {
    await shellOutput(page, pane, "\x1b[?1049h\x1b[?1000h\x1b[?1006h");
    await runPalette(page, "Restart Shell");
    await expect.poll(() => screenText(page, pane)).toMatch(/>\s*$/);
    const state = await page.evaluate((id) => {
      const t = window.__ELECXTERM_REGISTRY__.getTerminal(id);
      return { buffer: t.buffer.active.type, mouse: t.modes.mouseTrackingMode };
    }, pane);
    expect(state).toEqual({ buffer: "normal", mouse: "none" });
    await runCommand(page, "echo usable");
    await expect.poll(() => screenText(page, pane)).toContain("\nusable");
  });

  test("a selection released outside the pane is copied", async ({ page }) => {
    await split(page);
    await setClipboard(page, "OLD");
    const from = await cell(page, pane, 0, 0);
    const box = (await page.locator(`[data-pane-id="${pane}"]`).boundingBox())!;
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width + 100, from.y, { steps: 5 });
    await page.mouse.up();
    await expect.poll(() => clipboard(page)).toContain("Windows");
  });

  test("copy on select can be turned off", async ({ page }) => {
    await page.keyboard.press("Control+Shift+Period");
    await dialog(page, "Settings").getByRole("switch", { name: "Copy on select" }).click();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await setClipboard(page, "OLD");
    const [from, to] = [await cell(page, pane, 0, 0), await cell(page, pane, 20, 0)];
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 5 });
    await page.mouse.up();
    await page.waitForTimeout(200);
    expect(await clipboard(page)).toBe("OLD");
  });

  test("the scrollback size setting reaches open terminals and is remembered", async ({ page }) => {
    const scrollback = async () => {
      const [id] = await paneIds(page);
      return page.evaluate((i) => window.__ELECXTERM_REGISTRY__.getTerminal(i).options.scrollback, id);
    };
    expect(await scrollback()).toBe(10000);
    await page.keyboard.press("Control+Shift+Period");
    await dialog(page, "Settings").getByRole("radio", { name: "50,000" }).click();
    await expect.poll(scrollback).toBe(50000);
    await expect.poll(async () => (await stored(page, "preferences"))?.scrollback).toBe(50000);
    await page.reload();
    await expect(visiblePanes(page)).toHaveCount(1);
    await expect.poll(scrollback).toBe(50000);
  });

  for (const [kind, text] of [
    ["plain", "https://example.com/link"],
    ["OSC 8", "\x1b]8;;https://example.com/link\x1b\\some link text here\x1b]8;;\x1b\\"],
  ]) {
    test(`a ${kind} link opens in the browser with Ctrl+click only`, async ({ page, context }) => {
      await context.route("https://example.com/**", (r) => r.fulfill({ body: "ok" }));
      let asked = false;
      page.on("dialog", (d) => {
        asked = true;
        void d.dismiss();
      });
      await shellOutput(page, pane, `\x1b[2J\x1b[H${text}`);
      const at = await cell(page, pane, 5, 0);
      await page.mouse.move(at.x - 20, at.y);
      await page.mouse.move(at.x, at.y);
      await page.waitForTimeout(300);
      await page.mouse.click(at.x, at.y);
      await page.waitForTimeout(200);
      expect(await appLog(page)).toEqual([]);

      await page.keyboard.down("Control");
      await page.mouse.click(at.x, at.y);
      await page.keyboard.up("Control");
      await expect
        .poll(() => appLog(page))
        .toEqual([{ cmd: "plugin:opener|open_url", url: "https://example.com/link" }]);
      expect(asked).toBe(false);
    });
  }

  test("every byte of output is acknowledged, so the backend can hold a flood back", async ({ page }) => {
    await runCommand(page, "flood 3");
    await expect.poll(() => screenText(page, pane), { timeout: 20_000 }).toMatch(/>\s*$/);
    const flow = () => page.evaluate((id) => window.__ELECXTERM_MOCK__.flow(id), pane);
    // 少量の残りはまとめて知らせるので、上限（Rust 側の HIGH_WATER）よりずっと小さければよい
    await expect.poll(async () => (await flow()).bytes - (await flow()).acked).toBeLessThan(200_000);
    expect((await flow()).acked).toBeGreaterThan(3_000_000);
  });

  test("a hidden window does not hold output back", async ({ page }) => {
    // 隠れたページでは xterm の処理（タイマー）がほとんど進まない。処理を待つとコマンドまで止まってしまう
    const flow = await page.evaluate(async (id) => {
      const mock = window.__ELECXTERM_MOCK__;
      Object.defineProperty(document, "hidden", { configurable: true, value: false });
      mock.raw(id, "x".repeat(300_000));
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      document.dispatchEvent(new Event("visibilitychange"));
      mock.raw(id, "y".repeat(300_000));
      for (let i = 0; i < 20; i++) await Promise.resolve();
      return mock.flow(id);
    }, pane);
    expect(flow.bytes - flow.acked).toBeLessThan(200_000);
  });

  test("dropping files types their quoted paths into the pane under the pointer", async ({ page }) => {
    const [, right] = await split(page);
    await page.keyboard.press("Control+Shift+P");
    await expectFocusedPane(page, pane);
    const at = await cell(page, right, 5, 5);
    await page.evaluate(
      ([x, y]) =>
        window.__ELECXTERM_MOCK__.emit("tauri://drag-drop", {
          paths: ["C:\\work\\a.txt", "C:\\my files\\b.txt"],
          position: { x: x * devicePixelRatio, y: y * devicePixelRatio },
        }),
      [at.x, at.y]
    );
    await expect.poll(() => ptyInput(page, right)).toContain('C:\\work\\a.txt "C:\\my files\\b.txt"');
    await expectFocusedPane(page, right);
  });
});

test.describe("pasting", () => {
  const confirm = (page: Page) => dialog(page, "Paste multiple lines?");

  test("several lines ask first, and Cancel sends nothing", async ({ page }) => {
    await setClipboard(page, "echo one\r\necho two\r\n");
    await page.keyboard.press("Control+V");
    await expect(confirm(page)).toContainText("echo one");
    expect(await ptyInput(page, pane)).not.toContain("echo one");
    await page.keyboard.press("Escape");
    await expect(confirm(page)).toHaveCount(0);
    expect(await ptyInput(page, pane)).not.toContain("echo one");

    // 右クリックの貼り付けも同じ
    await visiblePanes(page).first().click({ button: "right", position: { x: 300, y: 300 } });
    await expect(confirm(page)).toBeVisible();
    await page.keyboard.press("Enter");
    await expect.poll(() => ptyInput(page, pane)).toContain("echo one\recho two\r");
    await expectFocusedPane(page, pane);
  });

  test("one line, or a program that takes bracketed paste, does not ask", async ({ page }) => {
    await setClipboard(page, "echo single");
    await page.keyboard.press("Control+V");
    await expect.poll(() => ptyInput(page, pane)).toContain("echo single");
    await shellOutput(page, pane, "\x1b[?2004h");
    await setClipboard(page, "aa\r\nbb");
    await page.keyboard.press("Control+V");
    await expect.poll(() => ptyInput(page, pane)).toContain("aa\rbb");
    await expect(confirm(page)).toHaveCount(0);
  });

  test("the question can be turned off", async ({ page }) => {
    await page.keyboard.press("Control+Shift+Period");
    await dialog(page, "Settings").getByRole("switch", { name: "Warn before pasting multiple lines" }).click();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await setClipboard(page, "echo one\r\necho two");
    await page.keyboard.press("Control+V");
    await expect.poll(() => ptyInput(page, pane)).toContain("echo one\recho two");
  });
});

test.describe("running commands", () => {
  test("Enter on Cancel cancels", async ({ page }) => {
    await split(page);
    await runCommand(page, "sleep 30");
    await page.waitForTimeout(300);
    await page.keyboard.press("Control+Shift+W");
    await expect(dialog(page, "Close pane?")).toBeVisible();
    await page.keyboard.press("Shift+Tab");
    await expect(dialog(page, "Close pane?").getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.waitForTimeout(500);
    await expect(visiblePanes(page)).toHaveCount(2);
  });

  test("the question names the command, not what a full-screen program draws", async ({ page }) => {
    await split(page);
    const [, busy] = await paneIds(page);
    await runCommand(page, "sleep 30");
    await page.waitForTimeout(400);
    const screen = Array.from({ length: 20 }, (_, i) => `TUI CONTENT ${i} ${"x".repeat(60)}`).join("\r\n");
    await shellOutput(page, busy, `\x1b[?1049h\x1b[2J\x1b[H${screen}`);
    await page.keyboard.press("Control+Shift+W");
    await expect(dialog(page, "Close pane?").getByRole("listitem")).toHaveText(["sleep 30"]);
  });

  test("restarting the shell asks", async ({ page }) => {
    await runCommand(page, "sleep 30");
    await page.waitForTimeout(400);
    await runPalette(page, "Restart Shell");
    await expect(dialog(page, "Restart shell?")).toContainText("sleep 30");
    await page.keyboard.press("Escape");
    expect((await ptyLog(page)).filter((e) => e.cmd === "create_pty")).toHaveLength(1);
    await expect(page.getByRole("dialog")).toHaveCount(0);

    await runPalette(page, "Restart Shell");
    await expect(dialog(page, "Restart shell?")).toBeVisible();
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await startedShells(page)).length).toBe(2);
  });

  test("closing the window asks", async ({ page }) => {
    const close = page.getByRole("button", { name: "Close", exact: true });
    await runCommand(page, "sleep 30");
    await page.waitForTimeout(400);
    await close.click();
    await expect(dialog(page, "Close elecxterm?")).toContainText("sleep 30");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(await appLog(page)).toEqual([]);

    await close.click();
    await expect(dialog(page, "Close elecxterm?")).toBeVisible();
    await page.keyboard.press("Enter");
    await expect.poll(() => appLog(page)).toEqual([{ cmd: "plugin:window|destroy" }]);
  });

  test("closing the window without a running command does not ask", async ({ page }) => {
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await expect.poll(() => appLog(page)).toEqual([{ cmd: "plugin:window|destroy" }]);
  });
});

test.describe("panes", () => {
  test("Equalize Pane Sizes gives nested splits the same size", async ({ page }) => {
    await split(page);
    await split(page);
    await runPalette(page, "Equalize Pane Sizes");
    await expect
      .poll(async () => {
        const widths = await paneWidths(page);
        return Math.max(...widths) - Math.min(...widths);
      })
      .toBeLessThan(12);
  });

  test("double-clicking a divider evens out the panes on both sides", async ({ page }) => {
    await split(page);
    await split(page);
    await page.getByRole("separator").first().dblclick();
    await expect
      .poll(async () => {
        const widths = await paneWidths(page);
        return Math.max(...widths) - Math.min(...widths);
      })
      .toBeLessThan(12);
  });

  test("a directory that only starts like the home directory is shown in full", async ({ page }) => {
    const path = page.getByTitle("Copy path");
    await runCommand(page, "cd C:\\Users\\demolition");
    await expect(path).toHaveText("C:\\Users\\demolition");
    await runCommand(page, "cd C:\\Users\\demo\\src");
    await expect(path).toHaveText("~\\src");
  });
});

test.describe("settings", () => {
  test("are saved even when no start directory was ever chosen", async ({ page }) => {
    await page.keyboard.press("Control+Shift+Equal");
    await expect(page.getByTitle(/^Font size/)).toHaveText("15px");
    await expect.poll(() => stored(page, "fontSize")).toBe(15);
    await page.reload();
    await expect(visiblePanes(page)).toHaveCount(1);
    await expect(page.getByTitle(/^Font size/)).toHaveText("15px");
  });

  test("the start directory is the same on every tab and can be cleared", async ({ page }) => {
    const field = page.getByPlaceholder("Home directory");
    const setDir = async (dir: string) => {
      await page.keyboard.press("Control+Shift+Period");
      await field.fill(dir);
      await field.press("Enter");
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
    };
    await setDir("C:\\AAA");
    await page.keyboard.press("Control+Shift+T");
    await expect(tabs(page)).toHaveCount(2);
    await setDir("C:\\BBB");
    await page.keyboard.press("Control+Shift+B");
    await page.keyboard.press("Control+Shift+Period");
    await expect(field).toHaveValue("C:\\BBB");

    await field.fill("");
    await field.press("Enter");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.keyboard.press("Control+Shift+T");
    await expect(tabs(page)).toHaveCount(3);
    const [fresh] = await paneIds(page);
    await waitForPrompt(page, fresh);
    expect(await screenText(page, fresh)).toContain("C:\\Users\\demo>");
  });

  test("the default shell is used for new tabs", async ({ page }) => {
    const settings = dialog(page, "Settings");
    await page.keyboard.press("Control+Shift+Period");
    await settings.getByRole("radio", { name: "PowerShell" }).click();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.keyboard.press("Control+Shift+T");
    await expect.poll(() => startedShells(page)).toEqual(["cmd.exe", "pwsh.exe"]);

    await page.keyboard.press("Control+Shift+Period");
    await settings.getByRole("radio", { name: "Custom" }).click();
    await settings.getByLabel("Shell path").fill("wsl.exe");
    await settings.getByLabel("Shell path").press("Enter");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.keyboard.press("Control+Shift+T");
    await expect.poll(() => startedShells(page)).toEqual(["cmd.exe", "pwsh.exe", "wsl.exe"]);
    // 分割のキーはシェルが決まっている（既定のシェルに左右されない）
    await page.keyboard.press("Control+Shift+D");
    await expect.poll(async () => (await startedShells(page)).pop()).toBe("cmd.exe");
  });
});

test.describe("focus", () => {
  test("clicking the window chrome gives the keyboard back to the terminal", async ({ page }) => {
    await page.getByRole("button", { name: /Switch to light theme/ }).click();
    await page.waitForTimeout(1000);
    await expectFocusedPane(page, pane);

    await tabs(page).first().click();
    await page.waitForTimeout(200);
    await expectFocusedPane(page, pane);

    await page.getByTitle("Copy path").click();
    await page.waitForTimeout(200);
    await expectFocusedPane(page, pane);
  });

  test("cancelling a rename gives the keyboard back to the terminal", async ({ page }) => {
    await tabs(page).first().dblclick();
    await expect(page.getByLabel("Tab name")).toBeFocused();
    await page.waitForTimeout(200);
    await expect(page.getByLabel("Tab name")).toBeFocused();
    await page.keyboard.press("Escape");
    await expectFocusedPane(page, pane);
  });

  test("the Restart button focuses the restarted pane", async ({ page }) => {
    const [, second] = await split(page);
    await runCommand(page, "exit");
    await expect.poll(() => screenText(page, second)).toContain("Process exited");
    await page.keyboard.press("Control+Shift+P");
    await expectFocusedPane(page, pane);
    await page.getByRole("button", { name: "Restart" }).click();
    await expectFocusedPane(page, second);
  });

  for (const [name, keys] of [
    ["Settings", "Control+Shift+Period"],
    ["Keyboard shortcuts", "Control+Shift+Slash"],
  ] as const) {
    test(`${name} keeps the keyboard to itself while open`, async ({ page }) => {
      const before = await ptyInput(page, pane);
      await page.keyboard.press(keys);
      await expect(dialog(page, name)).toBeVisible();
      await page.keyboard.type("x");
      for (let i = 0; i < 60; i++) await page.keyboard.press("Tab");
      const inside = () =>
        page.evaluate(() => document.activeElement?.closest('[role="dialog"]')?.getAttribute("aria-label"));
      expect(await inside()).toBe(name);
      await page.keyboard.press("Shift+Tab");
      expect(await inside()).toBe(name);
      expect(await ptyInput(page, pane)).toBe(before);
    });
  }

  test("keys go to the dialog on top when two are open", async ({ page }) => {
    await runCommand(page, "sleep 30");
    await page.waitForTimeout(400);
    await page.keyboard.press("Control+Shift+Period");
    await expect(dialog(page, "Settings")).toBeVisible();
    // タスクバーや Alt+F4 から閉じると、設定の上に確認が重なる
    await page.evaluate(() => window.__ELECXTERM_MOCK__.emit("tauri://close-requested"));
    const confirm = dialog(page, "Close elecxterm?");
    await expect(confirm.getByRole("button", { name: /^Close/ })).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
    // 確認の裏で別のダイアログを開かない
    await page.keyboard.press("Control+Shift+K");
    await page.waitForTimeout(300);
    await expect(dialog(page, "Command palette")).toHaveCount(0);

    await page.keyboard.press("Escape");
    await expect(confirm).toHaveCount(0);
    await expect(dialog(page, "Settings")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expectFocusedPane(page, pane);
  });

  test("the find bar gets the keyboard back after a dialog and after its own buttons", async ({ page }) => {
    await page.keyboard.press("Control+Shift+S");
    const find = page.getByLabel("Find in terminal");
    await expect(find).toBeFocused();
    await page.getByRole("button", { name: "Match case" }).click();
    await expect(find).toBeFocused();
    await page.keyboard.press("Control+Shift+K");
    await expect(dialog(page, "Command palette")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(find).toBeFocused();
  });

  test("the shell menu is wide enough for its shortcut", async ({ page }) => {
    await page.getByRole("button", { name: "New tab with shell…" }).click();
    const menu = page.getByRole("menu");
    const right = (await menu.boundingBox())!;
    const key = (await menu.locator("kbd").last().boundingBox())!;
    expect(key.x + key.width).toBeLessThan(right.x + right.width);
  });

  test("menus work with the arrow keys and give the keyboard back", async ({ page }) => {
    const before = await ptyInput(page, pane);
    await page.getByRole("button", { name: "New tab with shell…" }).click();
    const menu = page.getByRole("menu");
    await expect(menu.getByRole("menuitem", { name: "Command Prompt" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expectFocusedPane(page, pane);

    await page.getByRole("button", { name: "New tab with shell…" }).click();
    await expect(menu.getByRole("menuitem", { name: "Command Prompt" })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect.poll(() => startedShells(page)).toEqual(["cmd.exe", "pwsh.exe"]);
    const [opened] = await paneIds(page);
    await expectFocusedPane(page, opened);
    expect(await ptyInput(page, pane)).toBe(before);
    await expectNoLeakedShells(page);
  });
});

test("jumping to a tab does not use up the palette's recent commands", async ({ page }) => {
  await runPalette(page, "Next Tab");
  await runPalette(page, "Tab 1: demo");
  const recent = await page.evaluate(() => JSON.parse(localStorage.getItem("elecxterm-palette-recent") ?? "[]"));
  expect(recent).toEqual(["next-tab"]);
});

test("an error while starting is shown instead of an invisible window", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("elecxterm-theme", "system");
    // index.html のスクリプトの後、最初の描画で落とす
    const original = window.matchMedia.bind(window);
    let calls = 0;
    window.matchMedia = (query) => {
      if (query.includes("prefers-color-scheme") && calls++ > 0) throw new Error("boom");
      return original(query);
    };
  });
  await page.goto("/");
  await expect(page.getByText("Something went wrong")).toBeVisible();
});
