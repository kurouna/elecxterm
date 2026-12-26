import { expect, Page, test } from "@playwright/test";
import {
  allPaneIds, expectFocusedPane, expectNoLeakedShells, openApp, paneIds, ptyInput, runCommand, runPalette,
  screenText, settled, shellOutput, stored, tabs, visiblePanes, waitForPrompt,
} from "./helpers";

/** コードレビュー（2026-12）で見つかった不具合が戻ってこないことを確かめる */

let pane: string;

test.beforeEach(async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await openApp(page);
  [pane] = await paneIds(page);
  await waitForPrompt(page, pane);
  // 電源オンの演出中は座標がずれるので、終わるのを待つ
  await settled(page);
});

const dialog = (page: Page, name: string) => page.getByRole("dialog", { name });

/** 今のペインが保存されるのを待って、読み直す（保存の前だと、復元されずに別のペインになる） */
async function restart(page: Page) {
  await expect.poll(async () => (await stored(page, "tabs"))?.[0]?.activePaneId).toBe(pane);
  await page.reload();
  await waitForPrompt(page, pane);
}

async function split(page: Page, keys = "Control+Shift+D") {
  const before = await visiblePanes(page).count();
  await page.keyboard.press(keys);
  await expect(visiblePanes(page)).toHaveCount(before + 1);
  const ids = await paneIds(page);
  await waitForPrompt(page, ids[ids.length - 1]);
  await settled(page);
  return ids;
}

async function newTab(page: Page) {
  const before = await tabs(page).count();
  await page.keyboard.press("Control+Shift+T");
  await expect(tabs(page)).toHaveCount(before + 1);
  await waitForPrompt(page, (await paneIds(page))[0]);
  await settled(page);
}

async function openSettings(page: Page) {
  await page.keyboard.press("Control+Shift+Period");
  await page.waitForTimeout(500);
  return dialog(page, "Settings");
}

/** 検索結果のハイライトの色（無ければ空） */
const highlight = (page: Page) =>
  page.evaluate((id) => {
    type Decorated = { _core: { _decorationService: { decorations: Iterable<{ isDisposed: boolean; options: { backgroundColor?: string } }> } } };
    const t = window.__ELECXTERM_REGISTRY__.getTerminal(id) as unknown as Decorated;
    // xterm は破棄した装飾をすぐには一覧から外さない
    return [...t._core._decorationService.decorations].filter((d) => !d.isDisposed).map((d) => d.options.backgroundColor).filter(Boolean)[0] ?? "";
  }, pane);

/** 色（#rgb / rgb() / color()）どうしのコントラスト比を、ブラウザに計算させる */
const contrast = (page: Page, a: string, b: string) =>
  page.evaluate(([a, b]) => {
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    const lum = (color: string) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, bl] = [...ctx.getImageData(0, 0, 1, 1).data].map((v) => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
    };
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  }, [a, b]);

test.describe("panes", () => {
  test("a pane closed while its shell is starting leaves no state behind", async ({ page }) => {
    await page.evaluate(() => { window.__ELECXTERM_MOCK__.delays.start = 1200; });
    await page.keyboard.press("Control+Shift+D");
    await expect(visiblePanes(page)).toHaveCount(2);
    await page.waitForTimeout(20);
    await page.keyboard.press("Control+Shift+W");
    await expect(visiblePanes(page)).toHaveCount(1);
    // 起動が終わる前にも出力は届く
    await page.waitForTimeout(1500);
    expect(await page.evaluate(() => window.__ELECXTERM_REGISTRY__.paneStateIds())).toEqual(await allPaneIds(page));
    await expectNoLeakedShells(page);
  });

  test("output of a shell that is still starting does not reach a closed pane", async ({ page }) => {
    // 新しいタブの起動中に閉じ、その後で出力が届く
    await page.evaluate(() => { window.__ELECXTERM_MOCK__.delays.start = 1200; });
    await page.keyboard.press("Control+Shift+T");
    await expect(tabs(page)).toHaveCount(2);
    await tabs(page).nth(1).getByRole("button").click({ force: true });
    await expect(tabs(page)).toHaveCount(1);
    await page.waitForTimeout(1500);
    expect(await page.evaluate(() => window.__ELECXTERM_REGISTRY__.paneStateIds())).toEqual([pane]);
    await expect(page.getByText("updated")).toHaveCount(0);
  });

  test("the divider stays under the pointer", async ({ page }) => {
    await split(page);
    const divider = page.getByRole("separator").first();
    const from = (await divider.boundingBox())!;
    await page.mouse.move(from.x + 3, 400);
    await page.mouse.down();
    await page.mouse.move(from.x + 3 + 450, 400, { steps: 5 });
    await page.mouse.up();
    expect(Math.abs((await divider.boundingBox())!.x - from.x - 450)).toBeLessThan(0.6);
  });

  test("the split buttons name the key that opens the same shell", async ({ page }) => {
    const button = (id: string) => page.locator(`.pane[data-pane-id="${id}"]`).getByRole("button", { name: "Split right" });
    await expect(button(pane)).toHaveAttribute("title", "Split right (Ctrl+Shift+D)");
    const [, right] = await split(page, "Control+Alt+D");
    await expect(button(right)).toHaveAttribute("title", "Split right (Ctrl+Alt+D)");
  });

  test("double-clicking a button is not a double click on what it sits on", async ({ page }) => {
    await split(page);
    await page.locator(`.pane[data-pane-id="${pane}"]`).getByRole("button", { name: "Find" }).dblclick();
    await page.waitForTimeout(500);
    // 見出しのダブルクリックはズーム
    await expect(visiblePanes(page)).toHaveCount(2);

    // タブのダブルクリックは名前の変更。× では始めない
    await newTab(page);
    await tabs(page).nth(1).getByRole("button", { name: /^Close/ }).dblclick();
    expect(await page.getByRole("textbox", { name: "Tab name" }).count()).toBe(0);
    await expect(tabs(page)).toHaveCount(1);
  });

  test("Jump to bottom does not cover the exit banner on a narrow pane", async ({ page }) => {
    const [, right] = await split(page);
    await split(page);
    await page.locator(`.pane[data-pane-id="${right}"]`).click();
    await shellOutput(page, right, Array.from({ length: 80 }, (_, i) => `line ${i}`).join("\r\n") + "\r\n");
    await page.evaluate((id) => window.__ELECXTERM_MOCK__.emit(`pty-exit-${id}`, { code: 1 }), right);
    await page.waitForTimeout(600);
    await settled(page);
    await page.evaluate((id) => window.__ELECXTERM_REGISTRY__.getTerminal(id).scrollToTop(), right);
    const jump = (await page.getByRole("button", { name: "Jump to bottom" }).boundingBox())!;
    await page.waitForTimeout(300);
    await settled(page);
    const banner = (await page.getByText("Process exited (code 1)").locator("..").boundingBox())!;
    expect(jump.y + jump.height <= banner.y || jump.x + jump.width <= banner.x).toBe(true);
  });

  /** 電源オンの演出が、始まった・最後まで再生された・途中で打ち切られた、を順に記録する */
  const recordPowerOn = (page: Page) =>
    page.locator(`.pane[data-pane-id="${pane}"]`).evaluate((el) => {
      // 時間で測ると、混んでいるときに通知の遅れでぶれる。最後まで再生されたかを見る
      const log: string[] = ((window as unknown as { powerOn: string[] }).powerOn = []);
      for (const type of ["animationstart", "animationend", "animationcancel"]) {
        el.addEventListener(type, (e) => {
          if (e.target === el && (e as AnimationEvent).animationName === "crt-power-on") log.push(type.slice(9));
        });
      }
    });
  const powerOnLog = (page: Page) => page.evaluate(() => (window as unknown as { powerOn: string[] }).powerOn);

  test("a second restart plays its power-on to the end", async ({ page }) => {
    await recordPowerOn(page);
    const exit = () => page.evaluate((id) => window.__ELECXTERM_MOCK__.emit(`pty-exit-${id}`, { code: 0 }), pane);
    await exit();
    await page.keyboard.press("Enter");
    await expect.poll(() => powerOnLog(page)).toContain("start");
    await page.waitForTimeout(200);
    await page.evaluate((id) => window.__ELECXTERM_MOCK__.emit(`pty-exit-${id}_r1`, { code: 0 }), pane);
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await powerOnLog(page)).filter((type) => type === "start")).toHaveLength(2);
    await expect.poll(async () => (await powerOnLog(page)).slice(-1)).toEqual(["end"]);
  });

  test("a power-on that starts late on a busy machine is not cut short", async ({ page }) => {
    await recordPowerOn(page);
    // 演出を掛けた直後に主スレッドが塞がると、その分だけ遅れて始まる
    await page.locator(`.pane[data-pane-id="${pane}"]`).evaluate((el) => {
      const observer = new MutationObserver(() => {
        if (!el.classList.contains("crt-on")) return;
        observer.disconnect();
        const until = performance.now() + 300;
        while (performance.now() < until);
      });
      observer.observe(el, { attributes: true, attributeFilter: ["class"] });
    });
    await page.evaluate((id) => window.__ELECXTERM_MOCK__.emit(`pty-exit-${id}`, { code: 0 }), pane);
    await page.keyboard.press("Enter");
    await expect.poll(() => powerOnLog(page)).toHaveLength(2);
    expect(await powerOnLog(page)).toEqual(["start", "end"]);
    await expect(page.locator(`.pane[data-pane-id="${pane}"]`)).not.toHaveClass(/crt-on/);
  });

  test("a pane whose saved id has a quote in it can still be closed", async ({ page }) => {
    const odd = 'pa"ne';
    await page.addInitScript((id) => {
      const leaf = (i: string) => ({ type: "pane", id: i, shell: "cmd.exe" });
      localStorage.setItem("elecxterm-mock-store", JSON.stringify({
        tabs: [{ id: 'ta"b', name: "Tab 1", activePaneId: id, layout: { id: "s", type: "horizontal", ratio: [0.5, 0.5], children: [leaf(id), leaf("other")] } }],
      }));
    }, odd);
    await page.reload();
    await expect(visiblePanes(page)).toHaveCount(2);
    await waitForPrompt(page, odd);
    await page.waitForTimeout(600);
    await page.keyboard.press("Control+Shift+W");
    await expect(visiblePanes(page)).toHaveCount(1);
  });

  test("moving between panes does not redraw the others", async ({ page }) => {
    await split(page);
    await split(page);
    await newTab(page);
    // 開発ツールと同じ方法で、描き直されたコンポーネントを数える
    const counts = await page.evaluate(async () => {
      type Fiber = { type: unknown; flags: number; child: Fiber | null; sibling: Fiber | null; alternate: Fiber | null };
      const hook = (window as unknown as { __REACT_DEVTOOLS_GLOBAL_HOOK__: { onCommitFiberRoot: (id: number, root: { current: Fiber }) => void } }).__REACT_DEVTOOLS_GLOBAL_HOOK__;
      const out: Record<string, number> = {};
      const walk = (next: Fiber | null) => {
        for (let f = next; f; f = f.sibling) {
          if (f.alternate) {
            const name = (f.type as { name?: string } | null)?.name;
            if (name && f.flags & 1) out[name] = (out[name] ?? 0) + 1;
            if (f.child === f.alternate.child) continue;
          }
          walk(f.child);
        }
      };
      const original = hook.onCommitFiberRoot;
      hook.onCommitFiberRoot = function (id, root) {
        walk(root.current);
        return original.apply(this, [id, root]);
      };
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "b", code: "KeyB", ctrlKey: true, shiftKey: true, bubbles: true }));
      await new Promise((r) => setTimeout(r, 700));
      for (const k of Object.keys(out)) delete out[k];
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", code: "KeyP", ctrlKey: true, shiftKey: true, bubbles: true }));
      await new Promise((r) => setTimeout(r, 500));
      return { ...out };
    });
    expect(counts.App).toBeGreaterThan(0);
    // 4 枚のうち、フォーカスを失う 1 枚と受け取る 1 枚だけ（開発時は StrictMode でも commit は 1 回ずつ）
    expect(counts.TerminalPaneComponent).toBeLessThanOrEqual(2);
  });
});

test.describe("keys", () => {
  test("shortcuts do not act behind an open menu", async ({ page }) => {
    await newTab(page);
    await tabs(page).nth(1).click({ button: "right" });
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    await page.keyboard.press("Control+Shift+W");
    await page.keyboard.press("Control+Shift+K");
    await page.waitForTimeout(600);
    await expect(tabs(page)).toHaveCount(2);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    // 閉じれば元どおり効く
    await page.keyboard.press("Control+Shift+W");
    await expect(tabs(page)).toHaveCount(1);
  });

  test("a menu goes away with its tab instead of blocking the window", async ({ page }) => {
    await newTab(page);
    const second = tabs(page).nth(1);
    const box = (await second.boundingBox())!;
    // 閉じる演出の間に、そのタブのメニューを開く
    await second.click({ button: "middle" });
    await page.mouse.click(box.x + 40, box.y + 15, { button: "right" });
    await expect(tabs(page)).toHaveCount(1);
    await page.waitForTimeout(500);
    await page.getByRole("button", { name: "Settings" }).click({ timeout: 2000 });
    await expect(dialog(page, "Settings")).toBeVisible();
  });

  test("a key let go elsewhere does not send its release later", async ({ page }) => {
    await page.keyboard.down("z");
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    await page.keyboard.up("z");
    await page.evaluate((id) => window.__ELECXTERM_REGISTRY__.getTerminal(id).focus(), pane);
    const before = await ptyInput(page, pane);
    // ズームのショートカット（1 枚だけなので何も変わらず、フォーカスも移らない）
    await page.keyboard.press("Control+Shift+Z");
    await page.waitForTimeout(200);
    expect((await ptyInput(page, pane)).slice(before.length)).toBe("");
  });

  test("arrow keys move between tabs that have the focus, and Enter opens one", async ({ page }) => {
    await newTab(page);
    await tabs(page).nth(1).focus();
    await page.keyboard.press("ArrowLeft");
    await expect(tabs(page).nth(0)).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await expect(tabs(page).nth(1)).toBeFocused();
    await page.keyboard.press("Home");
    await page.keyboard.press("Enter");
    await expect(tabs(page).nth(0)).toHaveAttribute("aria-selected", "true");
    await expectFocusedPane(page, pane);
  });

  test("Up and Down in the tab menu pass the colors in one step", async ({ page }) => {
    await newTab(page);
    await tabs(page).nth(0).click({ button: "right" });
    const item = (name: string) => page.getByRole("menu").getByRole("menuitem", { name });
    await expect(item("Rename")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    const color = (name: string) => page.getByRole("menuitemradio", { name });
    await expect(color("Automatic color")).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(color("red tab color")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(item("Close other tabs")).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(color("Automatic color")).toBeFocused();
  });

  test("double-clicking a word while renaming keeps what was typed", async ({ page }) => {
    await tabs(page).first().dblclick();
    const input = page.getByRole("textbox", { name: "Tab name" });
    await input.fill("my new name");
    await input.dblclick({ position: { x: 12, y: 8 } });
    await expect(input).toHaveValue("my new name");
    // 右クリック・中クリックも、入力の邪魔をしない
    await input.click({ button: "middle" });
    await page.waitForTimeout(500);
    await expect(input).toHaveValue("my new name");
    await expect(tabs(page)).toHaveCount(1);
  });
});

test.describe("overview", () => {
  test("a palette opened while a card is lighting up stays open", async ({ page }) => {
    await split(page);
    await page.keyboard.press("Control+Shift+O");
    await page.waitForTimeout(500);
    await page.evaluate(() => {
      const press = (init: KeyboardEventInit) => window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init }));
      press({ key: "Enter", code: "Enter" });
      setTimeout(() => press({ key: "K", code: "KeyK", ctrlKey: true, shiftKey: true }), 60);
    });
    await expect(dialog(page, "Command palette")).toBeVisible();
    await page.waitForTimeout(500);
    await expect(dialog(page, "Command palette")).toBeVisible();
  });

  test("the preview has the terminal's colors", async ({ page }) => {
    const settings = await openSettings(page);
    await settings.getByRole("button", { name: /Dracula/ }).click();
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);
    await page.keyboard.press("Control+Shift+O");
    const preview = page.locator("[data-overview-pane] pre").first();
    await expect(preview).toContainText("Microsoft");
    expect(await preview.evaluate((el) => getComputedStyle(el).color)).toBe("rgb(248, 248, 242)");
    expect(await preview.evaluate((el) => getComputedStyle(el.parentElement!).backgroundColor)).toBe("rgb(40, 42, 54)");
  });
});

test.describe("settings", () => {
  test("a slow save cannot overwrite a newer one", async ({ page }) => {
    await page.waitForTimeout(700);
    await page.evaluate(() => { window.__ELECXTERM_MOCK__.delays.store = { key: "fontSize", ms: 1500 }; });
    await page.keyboard.press("Control+Shift+Equal");
    await page.waitForTimeout(700);
    await page.keyboard.press("Control+Shift+Equal");
    await page.waitForTimeout(2600);
    expect(await stored(page, "fontSize")).toBe(16);
  });

  test("an emptied font field goes back to the current font", async ({ page }) => {
    const settings = await openSettings(page);
    const field = settings.getByRole("textbox", { name: "Custom font-family" });
    const before = await field.inputValue();
    await field.fill("");
    await field.press("Enter");
    await expect(field).toHaveValue(before);
  });

  test("Reset can be undone, and forgets the custom shell", async ({ page }) => {
    const settings = await openSettings(page);
    await settings.getByRole("radio", { name: "Custom" }).click();
    await settings.getByRole("textbox", { name: "Shell path" }).fill("wsl.exe");
    await settings.getByRole("textbox", { name: "Shell path" }).press("Enter");
    await settings.getByRole("button", { name: "Increase font size" }).click();
    await settings.getByRole("button", { name: "Reset terminal settings" }).click();
    await expect(settings.getByText("14px")).toBeVisible();
    await settings.getByRole("radio", { name: "Custom" }).click();
    await expect(settings.getByRole("textbox", { name: "Shell path" })).toHaveValue("");
    await page.getByRole("button", { name: "Undo" }).click();
    await expect(settings.getByText("15px")).toBeVisible();
    await expect.poll(async () => (await stored(page, "preferences")).defaultShell).toBe("wsl.exe");
  });

  test("the background material is offered on Windows 11 only", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "userAgentData", {
        value: { getHighEntropyValues: async () => ({ platformVersion: "10.0.0" }) },
      });
    });
    await restart(page);
    const settings = await openSettings(page);
    await expect(settings.getByText("Notifications")).toHaveCount(1);
    await expect(settings.getByText("Background material")).toHaveCount(0);
  });

  test("choices move with the arrow keys and every field has a name", async ({ page }) => {
    const settings = await openSettings(page);
    const group = settings.getByRole("radiogroup", { name: "Scrollback" });
    await group.getByRole("radio", { name: "10,000" }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(group.getByRole("radio", { name: "50,000" })).toBeFocused();
    await expect(group.getByRole("radio", { name: "50,000" })).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("ArrowRight");
    await expect(group.getByRole("radio", { name: "1,000", exact: true })).toHaveAttribute("aria-checked", "true");
    const unnamed = await settings.locator("input, [role=radiogroup]").evaluateAll((els) => els.filter((e) => !e.getAttribute("aria-label")).length);
    expect(unnamed).toBe(0);
  });
});

test.describe("dialogs and toasts", () => {
  test("the help and the rename dialog can be used with the mouse", async ({ page }) => {
    await page.keyboard.press("Control+Shift+Slash");
    await page.waitForTimeout(500);
    await dialog(page, "Keyboard shortcuts").getByRole("button", { name: "Close" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);

    await runPalette(page, "Rename Tab");
    const rename = dialog(page, "Rename tab");
    await rename.getByRole("textbox").fill("build");
    await rename.getByRole("button", { name: /Rename/ }).click();
    await expect(tabs(page).first()).toContainText("build");
    await runPalette(page, "Rename Tab");
    await rename.getByRole("textbox").fill("other");
    await rename.getByRole("button", { name: /Cancel/ }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(tabs(page).first()).toContainText("build");
  });

  test("a toast waits while the pointer is on it", async ({ page }) => {
    await page.getByTitle("Copy path").click();
    const toast = page.getByText("Copied to clipboard");
    await toast.hover();
    await page.waitForTimeout(4600);
    await expect(toast).toBeVisible();
    await page.mouse.move(5, 400);
    await expect(toast).toHaveCount(0, { timeout: 6000 });
  });

  test("buttons that show on hover also show for the keyboard", async ({ page }) => {
    await split(page);
    const hidden = page.locator(`.pane[data-pane-id="${pane}"]`).getByRole("button", { name: "Find" });
    await hidden.focus();
    await expect.poll(() => hidden.evaluate((el) => getComputedStyle(el.parentElement!).opacity)).toBe("1");
  });
});

test.describe("colors", () => {
  for (const theme of ["dark", "light"] as const) {
    test(`text can be read in the ${theme} theme`, async ({ page }) => {
      await page.addInitScript((t) => localStorage.setItem("elecxterm-theme", t), theme);
      await restart(page);
      const css = (name: string) => page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);
      const low: string[] = [];
      for (const bg of ["--bg-main", "--bg-surface", "--bg-chrome"]) {
        for (const fg of ["--tx-primary", "--tx-secondary", "--tx-muted", "--accent", "--success", "--warning", "--danger", "--info"]) {
          const ratio = await contrast(page, await css(fg), await css(bg));
          if (ratio < 4.5) low.push(`${fg} on ${bg}: ${ratio.toFixed(2)}`);
        }
      }
      expect(low).toEqual([]);

      // 色の付いた面の上の文字
      await runCommand(page, "sleep 30");
      await page.waitForTimeout(400);
      await page.keyboard.press("Control+Shift+W");
      const [fg, bg] = await page.getByRole("button", { name: /^Close pane/ }).last()
        .evaluate((el) => [getComputedStyle(el).color, getComputedStyle(el).backgroundColor]);
      expect(await contrast(page, fg, bg)).toBeGreaterThanOrEqual(4.5);
    });

    test(`tab names in the overview can be read in the ${theme} theme`, async ({ page }) => {
      await page.addInitScript((t) => {
        localStorage.setItem("elecxterm-theme", t);
        const colors = ["red", "orange", "yellow", "green", "teal", "blue", "purple", "pink"];
        localStorage.setItem("elecxterm-mock-store", JSON.stringify({
          tabs: colors.map((color) => ({ id: color, name: color, renamed: true, color, activePaneId: `p-${color}`, layout: { type: "pane", id: `p-${color}`, shell: "cmd.exe" } })),
        }));
      }, theme);
      await page.reload();
      await expect(tabs(page)).toHaveCount(8);
      await waitForPrompt(page, "p-red");
      await page.keyboard.press("Control+Shift+O");
      for (const color of ["red", "orange", "yellow", "green", "teal", "blue", "purple", "pink"]) {
        const card = page.locator(`[data-overview-pane="p-${color}"]`);
        const fg = await card.getByText(color, { exact: true }).first().evaluate((el) => getComputedStyle(el).color);
        const bg = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--bg-main").trim());
        expect(await contrast(page, fg, bg), color).toBeGreaterThanOrEqual(4.5);
      }
    });
  }

  test("find highlights suit the terminal's own background", async ({ page }) => {
    // UI は明るく、端末の配色は暗い（Dracula に明るい版は無い）
    await page.evaluate(() => localStorage.setItem("elecxterm-theme", "light"));
    await restart(page);
    await page.keyboard.press("Control+Shift+S");
    await page.getByRole("textbox", { name: "Find in terminal" }).fill("Microsoft");
    await expect.poll(() => highlight(page)).not.toBe("");
    expect(await contrast(page, "#1f2937", await highlight(page))).toBeGreaterThan(4.5);

    // 検索したまま配色を変える
    const settings = await openSettings(page);
    await settings.getByRole("button", { name: /Dracula/ }).click();
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);
    await expect.poll(async () => contrast(page, "#f8f8f2", (await highlight(page)) || "#f8f8f2")).toBeGreaterThan(4.5);
  });
});

test("changing a find option counts the matches again", async ({ page }) => {
  await shellOutput(page, pane, "\r\nneedle Needle NEEDLE needles\r\n");
  await page.keyboard.press("Control+Shift+S");
  await page.getByRole("textbox", { name: "Find in terminal" }).fill("needle");
  await expect(page.getByText(/^\d of 4$/)).toBeVisible();
  await page.getByRole("button", { name: "Match case" }).click();
  await expect(page.getByText(/^\d of 2$/)).toBeVisible();
  await page.getByRole("button", { name: "Match whole word" }).click();
  await expect(page.getByText(/^\d of 1$/)).toBeVisible();
});

/** ペインの上へファイルを落とす */
async function dropFile(page: Page, id: string, path: string) {
  const box = (await page.locator(`.pane[data-pane-id="${id}"]`).boundingBox())!;
  await page.evaluate(
    ([x, y, p]) =>
      window.__ELECXTERM_MOCK__.emit("tauri://drag-drop", {
        paths: [p],
        position: { x: (x as number) * devicePixelRatio, y: (y as number) * devicePixelRatio },
      }),
    [box.x + 50, box.y + 100, path] as const
  );
}

test("dropped paths are quoted for the shell of the pane", async ({ page }) => {
  const [, right] = await split(page, "Control+Alt+D");
  const drop = (id: string, path: string) => dropFile(page, id, path);
  // PowerShell は二重引用符の中の $ を展開し、{ } で語を区切る
  await drop(right, "C:\\it's $home\\{a}.txt");
  await expect.poll(() => ptyInput(page, right)).toContain("'C:\\it''s $home\\{a}.txt'");
  await drop(right, "C:\\$x.txt");
  await expect.poll(() => ptyInput(page, right)).toContain("'C:\\$x.txt'");
  await drop(pane, "C:\\a&b!{c}.txt");
  await expect.poll(() => ptyInput(page, pane)).toContain('"C:\\a&b!{c}.txt"');
  expect(await screenText(page, pane)).toContain("a&b");
});

test.describe("notifications", () => {
  const notifyAfter = async (page: Page, value: string) => {
    const settings = await openSettings(page);
    await settings.getByRole("radiogroup", { name: "Notify after" }).getByRole("radio", { name: value }).click();
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);
  };

  test("a long command in another pane is reported, and Show goes there", async ({ page }) => {
    await notifyAfter(page, "5s");
    await runCommand(page, "sleep 6");
    const [, right] = await split(page);
    await expectFocusedPane(page, right);
    await expect(page.getByText("Command finished")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText(/sleep 6 · \d+s/)).toBeVisible();
    await page.getByRole("button", { name: "Show" }).click();
    await expectFocusedPane(page, pane);
  });

  test("nothing is reported for the pane in use, or when turned off", async ({ page }) => {
    await notifyAfter(page, "5s");
    const finished = async (times: number) => {
      await expect.poll(async () => (await screenText(page, pane)).split("slept 5s").length - 1, { timeout: 15_000 }).toBe(times);
      await page.waitForTimeout(400);
    };
    await runCommand(page, "sleep 5");
    await finished(1);
    await expect(page.getByText("Command finished")).toHaveCount(0);

    await notifyAfter(page, "Off");
    await runCommand(page, "sleep 5");
    await split(page);
    await finished(2);
    await expect(page.getByText("Command finished")).toHaveCount(0);
  });

  test("a bell marks the tab until it is opened", async ({ page }) => {
    await newTab(page);
    const bell = tabs(page).nth(0).getByLabel("Bell");
    await page.waitForTimeout(1200);
    await shellOutput(page, pane, "\x07");
    await expect(bell).toBeVisible();
    await tabs(page).nth(0).click();
    await expect(bell).toHaveCount(0);
  });
});

test("the theme and the color scheme are still there after a restart", async ({ page }) => {
  const settings = await openSettings(page);
  await settings.getByText("Daylight").click();
  await settings.getByRole("button", { name: /Solarized/ }).click();
  await expect.poll(async () => (await stored(page, "preferences")).colorScheme).toBe("solarized");
  await restart(page);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  const background = await page.evaluate((id) => window.__ELECXTERM_REGISTRY__.getTerminal(id).options.theme?.background, pane);
  expect(background).toBe("#fdf6e3");
});

test("the welcome card is shown once", async ({ browser }) => {
  // openApp は、このカードを出さないようにしている
  const page = await browser.newPage();
  await page.goto("/");
  const card = page.getByRole("dialog", { name: "Welcome to elecxterm" });
  await card.getByRole("button", { name: "All shortcuts" }).click();
  await expect(card).toHaveCount(0);
  await expect(dialog(page, "Keyboard shortcuts")).toBeVisible();
  await page.reload();
  await expect(visiblePanes(page)).toHaveCount(1);
  await page.waitForTimeout(1200);
  await expect(card).toHaveCount(0);
  await page.close();
});

test("arrow and Alt keys reach the shell as the keys they are", async ({ page }) => {
  const before = (await ptyInput(page, pane)).length;
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Alt+f");
  // 1 つの入力が 2 つの列（押す・離す）になる
  await expect.poll(async () => (await ptyInput(page, pane)).slice(before)).toBe(
    "\x1b[38;72;0;1;256;1_\x1b[38;72;0;0;256;1_\x1b[70;33;102;1;2;1_\x1b[70;33;102;0;2;1_"
  );
});

test("a path dropped while the shell is starting is quoted for that shell", async ({ page }) => {
  await page.evaluate(() => { window.__ELECXTERM_MOCK__.delays.start = 1500; });
  await page.keyboard.press("Control+Shift+D");
  await expect(visiblePanes(page)).toHaveCount(2);
  const [, right] = await paneIds(page);
  await page.waitForTimeout(700);
  await dropFile(page, right, "C:\\my files\\a.txt");
  await expect.poll(() => ptyInput(page, right)).toContain('"C:\\my files\\a.txt"');
});

test("a pane closed while it powers on drops that effect", async ({ page }) => {
  await page.keyboard.press("Control+Shift+D");
  await expect(visiblePanes(page)).toHaveCount(2);
  const [, right] = await paneIds(page);
  const element = page.locator(`.pane[data-pane-id="${right}"]`);
  await expect(element).toHaveClass(/crt-on/);
  await page.keyboard.press("Control+Shift+W");
  const classes = await page.evaluate(async (id) => {
    for (let i = 0; i < 60; i++) {
      const el = document.querySelector(`.pane[data-pane-id="${id}"]`);
      if (el?.classList.contains("crt-off")) return [...el.classList];
      await new Promise((r) => requestAnimationFrame(r));
    }
    return [];
  }, right);
  expect(classes).toContain("crt-off");
  expect(classes).not.toContain("crt-on");
});

test("resetting twice still lets the first reset be undone", async ({ page }) => {
  const settings = await openSettings(page);
  await settings.getByRole("button", { name: "Increase font size" }).click();
  const reset = settings.getByRole("button", { name: "Reset terminal settings" });
  await reset.click();
  await expect(settings.getByText("14px")).toBeVisible();
  await reset.click();
  await page.waitForTimeout(400);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(settings.getByText("15px")).toBeVisible();
});

test.describe("find bar", () => {
  test("an unfinished regular expression does not keep the old count", async ({ page }) => {
    await page.keyboard.press("Control+Shift+S");
    const field = page.getByRole("textbox", { name: "Find in terminal" });
    await page.getByRole("button", { name: "Use regular expression" }).click();
    await field.fill("Microsoft");
    await expect(page.getByText(/^\d of \d$/)).toBeVisible();
    await field.fill("Microsoft(");
    await expect(page.getByText("Invalid")).toBeVisible();
    await expect(page.getByText(/^\d of \d$/)).toHaveCount(0);
    await field.fill("Microsoft(?= )");
    await expect(page.getByText(/^\d of \d$/)).toBeVisible();
  });

  test("Esc closes it from its buttons too, and Enter there presses the button", async ({ page }) => {
    await page.keyboard.press("Control+Shift+S");
    const field = page.getByRole("textbox", { name: "Find in terminal" });
    await field.press("Tab");
    const matchCase = page.getByRole("button", { name: "Match case" });
    await expect(matchCase).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(matchCase).toHaveClass(/text-accent/);
    await page.keyboard.press("Escape");
    await expect(field).toHaveCount(0);
    await expectFocusedPane(page, pane);
  });
});

test("what floats over a narrow pane stays inside it", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 700 });
  for (let i = 0; i < 3; i++) await split(page);
  await runPalette(page, "Equalize");
  const ids = await paneIds(page);
  const id = ids[ids.length - 1];
  const paneBox = async () => (await page.locator(`.pane[data-pane-id="${id}"]`).boundingBox())!;
  const inside = async (box: { x: number; width: number }) => {
    const outer = await paneBox();
    expect(outer.width).toBeLessThan(260);
    expect(box.x).toBeGreaterThanOrEqual(outer.x);
    expect(box.x + box.width).toBeLessThanOrEqual(outer.x + outer.width);
  };
  await page.keyboard.press("Control+Shift+S");
  await page.waitForTimeout(500);
  await settled(page);
  const field = page.getByRole("textbox", { name: "Find in terminal" });
  await inside((await field.boundingBox())!);
  expect((await field.boundingBox())!.width).toBeGreaterThan(50);
  await inside((await page.getByRole("button", { name: "Next match" }).boundingBox())!);
  await page.keyboard.press("Escape");
  await expect(field).toHaveCount(0);

  await runCommand(page, "exit 3");
  await expect(page.getByText("Process exited (code 3)", { exact: true })).toBeVisible();
  await page.waitForTimeout(500);
  await settled(page);
  await inside((await page.getByText("Process exited (code 3)", { exact: true }).boundingBox())!);
  await inside((await page.getByRole("button", { name: "Restart" }).boundingBox())!);
});

test("switching the theme leaves the window alone while no material is used", async ({ page }) => {
  const calls = () => page.evaluate(() => window.__ELECXTERM_MOCK__.windowLog.length);
  await expect.poll(calls).toBeGreaterThan(0);
  const before = await calls();
  const settings = await openSettings(page);
  await settings.getByText("Daylight").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.waitForTimeout(300);
  expect(await calls()).toBe(before);
});

test.describe("opening something again while it is still closing", () => {
  /** 閉じる演出（約 0.26 秒）の途中で開き直しても、見える大きさで、入力先になっていること */
  const usable = async (page: Page, name: string) => {
    await page.waitForTimeout(800);
    await settled(page);
    await expect(dialog(page, name)).toHaveCount(1);
    const panel = await dialog(page, name).getByRole("button").last().boundingBox();
    expect(panel?.width ?? 0).toBeGreaterThan(20);
    expect(await dialog(page, name).evaluate((el) => el.contains(document.activeElement))).toBe(true);
  };

  for (const delay of [30, 130, 220]) {
    test(`a dialog (${delay} ms)`, async ({ page }) => {
      await openSettings(page);
      await page.keyboard.press("Control+Shift+Period");
      await page.waitForTimeout(delay);
      await page.keyboard.press("Control+Shift+Period");
      await usable(page, "Settings");
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expectFocusedPane(page, pane);
    });

    test(`the find bar (${delay} ms)`, async ({ page }) => {
      const field = page.getByRole("textbox", { name: "Find in terminal" });
      await page.keyboard.press("Control+Shift+S");
      await field.fill("Microsoft");
      await page.waitForTimeout(400);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(delay);
      await page.keyboard.press("Control+Shift+S");
      await page.waitForTimeout(800);
      await settled(page);
      await expect(field).toHaveCount(1);
      await expect(field).toBeFocused();
      expect((await field.boundingBox())!.width).toBeGreaterThan(100);
    });
  }

  test("the font size display", async ({ page }) => {
    const shown = page.locator('[role="status"] .crt-on', { hasText: "Aa" });
    await page.keyboard.press("Control+Shift+Minus");
    await expect(shown).toBeVisible();
    // 消え始めてから、もう一度変える
    await page.waitForTimeout(1000);
    await page.keyboard.press("Control+Shift+Minus");
    await page.waitForTimeout(450);
    await expect(shown).toHaveCount(1);
    expect((await shown.boundingBox())!.width).toBeGreaterThan(60);
  });

  test("the font size display stays in the middle while the old one goes out", async ({ page }) => {
    // 描画のたびに、出ている数と、新しい方の中央からのずれを記録する
    await page.evaluate(() => {
      const seen = ((window as unknown as { hud: { both: number; off: number } }).hud = { both: 0, off: 0 });
      const look = () => {
        const huds = [...document.querySelectorAll('[role="status"] .crt-on')].filter((el) => el.textContent?.startsWith("Aa"));
        if (huds.length > 1) {
          seen.both++;
          const box = huds[huds.length - 1].getBoundingClientRect();
          seen.off = Math.max(seen.off, Math.abs(box.left + box.width / 2 - innerWidth / 2));
        }
        requestAnimationFrame(look);
      };
      look();
    });
    const hud = () => page.evaluate(() => (window as unknown as { hud: { both: number; off: number } }).hud);
    // 閉じる演出は短く、テスト側から押すと間に合わないことがあるので、ページの中で押す
    const again = page.evaluate(async () => {
      while (!document.querySelector('[role="status"] .crt-on[inert]')) await new Promise(requestAnimationFrame);
      const key = { code: "Minus", key: "_", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true };
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", key));
    });
    await page.keyboard.press("Control+Shift+Minus");
    await again;
    await expect.poll(async () => (await hud()).both).toBeGreaterThan(2);
    await page.waitForTimeout(300);
    expect((await hud()).off).toBeLessThan(2);
  });

  for (const delay of [60, 200, 240]) {
    test(`a card in the overview that is filtered away and back (${delay} ms)`, async ({ page }) => {
      await split(page);
      await page.keyboard.press("Control+Shift+O");
      await page.waitForTimeout(500);
      await settled(page);
      const filter = page.getByRole("textbox", { name: "Filter panes" });
      const cards = page.locator("[data-overview-pane]");
      const width = (await cards.first().boundingBox())!.width;
      // 1 枚は残す（すべて消えると一覧ごと作り直される）
      await shellOutput(page, pane, "only-here");
      await page.waitForTimeout(600);
      await filter.fill("only-here");
      await page.waitForTimeout(delay);
      await filter.fill("");
      await page.waitForTimeout(900);
      await settled(page);
      await expect(cards).toHaveCount(2);
      for (const card of await cards.all()) expect((await card.boundingBox())!.width).toBeGreaterThan(width * 0.9);
    });

    test(`a tab menu (${delay} ms)`, async ({ page }) => {
      const { x, y } = (await tabs(page).first().boundingBox())!;
      const open = () => page.mouse.click(x + 40, y + 12, { button: "right" });
      await open();
      await page.waitForTimeout(400);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(delay);
      await open();
      await page.waitForTimeout(800);
      await settled(page);
      await expect(page.getByRole("menu")).toHaveCount(1);
      expect((await page.getByRole("menu").boundingBox())!.width).toBeGreaterThan(100);
      await page.keyboard.press("ArrowDown");
      expect(await page.getByRole("menu").evaluate((el) => el.contains(document.activeElement))).toBe(true);
    });
  }

  for (const delay of [60, 160, 230]) {
    test(`the line of a tab that is left and opened again (${delay} ms)`, async ({ page }) => {
      await newTab(page);
      const line = tabs(page).first().locator("[data-tab-line]");
      const second = tabs(page).nth(1).locator("[data-tab-line]");
      const { width, height } = (await second.boundingBox())!;
      await page.keyboard.press("Control+Shift+B");
      await page.waitForTimeout(700);
      await page.keyboard.press("Control+Shift+F");
      await page.waitForTimeout(delay);
      await page.keyboard.press("Control+Shift+B");
      await page.waitForTimeout(900);
      await settled(page);
      await expect(line).toHaveCount(1);
      const box = (await line.boundingBox())!;
      expect(box.height).toBeCloseTo(height, 1);
      expect(box.width).toBeCloseTo(width, 0);
    });
  }

  test("Ctrl+Tab twice in a row goes there and back", async ({ page }) => {
    const [, right] = await split(page);
    await page.keyboard.press("Control+Tab");
    await page.waitForTimeout(40);
    await page.keyboard.press("Control+Tab");
    await page.waitForTimeout(600);
    await expectFocusedPane(page, right);
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });
});

test.describe("restoring a session", () => {
  /** 保存されていた内容を差し替えて、起動し直す */
  const startWith = async (page: Page, saved: Record<string, unknown>) => {
    await page.addInitScript((data) => localStorage.setItem("elecxterm-mock-store", JSON.stringify(data)), saved);
    await page.reload();
  };
  const leaf = (id: string, extra = {}) => ({ type: "pane", id, shell: "cmd.exe", ...extra });

  test("a damaged session is repaired instead of keeping the app from starting", async ({ page }) => {
    await startWith(page, {
      activeTabId: "gone",
      fontSize: "big",
      preferences: { lineHeight: -3, scrollback: "many", colorScheme: 7, notifyAfterSeconds: null },
      tabs: [
        null,
        { id: "no-layout", name: "x" },
        { id: "t1", name: "kept", renamed: true, activePaneId: "nowhere", color: "plaid",
          layout: { id: "s", type: "horizontal", ratio: [5, "a"], children: [leaf("same"), leaf("same"), { type: "???" }] } },
        { id: "t1", name: "", layout: { id: "s2", type: "vertical", children: [leaf("single")] } },
      ],
    });
    await expect(tabs(page)).toHaveCount(2);
    await expect(tabs(page).first()).toContainText("kept");
    await expect(visiblePanes(page)).toHaveCount(2);
    const ids = await allPaneIds(page);
    expect(new Set(ids).size).toBe(3);
    await waitForPrompt(page, ids[0]);
    await settled(page);
    const [left, right] = await Promise.all(ids.slice(0, 2).map((id) => page.locator(`.pane[data-pane-id="${id}"]`).boundingBox()));
    expect(Math.abs(left!.width - right!.width)).toBeLessThan(3);
    await expect(page.getByTitle(/^Font size/)).toHaveText("14px");
    await expectNoLeakedShells(page);
  });

  test("more panes than the limit are not restored", async ({ page }) => {
    const tab = (id: string, count: number) => ({
      id, name: id, renamed: true, activePaneId: `${id}-0`,
      layout: { id: `s-${id}`, type: "horizontal", children: Array.from({ length: count }, (_, i) => leaf(`${id}-${i}`)) },
    });
    await startWith(page, { tabs: [tab("a", 10), tab("b", 5), tab("c", 2)] });
    await expect(tabs(page)).toHaveCount(2);
    expect(await allPaneIds(page)).toHaveLength(15);
    await expectNoLeakedShells(page);
  });

  test("a session saved by an old version, before there were tabs, is taken over", async ({ page }) => {
    await startWith(page, { layout: { id: "s", type: "vertical", ratio: [0.5, 0.5], children: [leaf("old-1"), leaf("old-2")] } });
    await expect(tabs(page)).toHaveCount(1);
    expect(await paneIds(page)).toEqual(["old-1", "old-2"]);
  });

  test("a pane comes back in the directory it was left in", async ({ page }) => {
    await runCommand(page, "cd projects");
    await expect.poll(async () => (await stored(page, "tabs"))?.[0].layout.cwd).toMatch(/\\projects$/);
    await restart(page);
    expect(await screenText(page, pane)).toContain("demo\\projects>");
    // 分割しても、同じ場所で開く
    const [, right] = await split(page);
    expect(await screenText(page, right)).toContain("demo\\projects>");
  });
});

test("the font size keys change, limit and reset the size", async ({ page }) => {
  const size = page.getByTitle(/^Font size/);
  await page.keyboard.press("Control+Shift+Equal");
  await expect(size).toHaveText("15px");
  await page.keyboard.press("Control+Shift+Minus");
  await page.keyboard.press("Control+Shift+Minus");
  await expect(size).toHaveText("13px");
  await page.keyboard.press("Control+0");
  await expect(size).toHaveText("14px");
  for (let i = 0; i < 30; i++) await page.keyboard.press("Control+Shift+Minus");
  const smallest = Number.parseInt(await size.innerText(), 10);
  expect(smallest).toBeGreaterThanOrEqual(6);
  await page.keyboard.press("Control+Shift+Backslash");
  await expect(size).toHaveText("14px");
});

test("a shell that fails to start says so, and Enter tries again", async ({ page }) => {
  await page.evaluate(() => { window.__ELECXTERM_MOCK__.delays.failStart = true; });
  await page.keyboard.press("Control+Shift+D");
  await expect(visiblePanes(page)).toHaveCount(2);
  const [, right] = await paneIds(page);
  await expect(page.getByText("Shell failed to start")).toBeVisible();
  expect(await screenText(page, right)).toContain("not found (mock)");
  await expectFocusedPane(page, right);
  await page.keyboard.press("Enter");
  await waitForPrompt(page, right);
  await expect(page.getByText("Shell failed to start")).toHaveCount(0);
  await runCommand(page, "echo back");
  await expect.poll(() => screenText(page, right)).toMatch(/^back$/m);
});

test("a pane whose shell failed to start closes without asking", async ({ page }) => {
  await page.evaluate(() => { window.__ELECXTERM_MOCK__.delays.failStart = true; });
  await page.keyboard.press("Control+Shift+D");
  await expect(page.getByText("Shell failed to start")).toBeVisible();
  const [, right] = await paneIds(page);
  await expectFocusedPane(page, right);
  await page.keyboard.press("Control+Shift+W");
  await expect(visiblePanes(page)).toHaveCount(1);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expectFocusedPane(page, pane);
  expect(await page.evaluate(() => window.__ELECXTERM_REGISTRY__.paneStateIds())).toEqual([pane]);
  await expectNoLeakedShells(page);
});
