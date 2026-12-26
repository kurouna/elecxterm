import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { KEYS, SHORTCUT_GROUPS } from "../src/keymap";
import { quotePath } from "../src/shells";
import type { LayoutNode, PaneNode, SplitNode } from "../src/types";
import { evenRatios, layoutRects, paneTitle, shellLabel, shortenPath } from "../src/services/paneInfo";
import { encodeWin32Key, KeyLike, PressedKeys, win32ModeChange } from "../src/services/win32Input";

/** 画面を開かずに確かめられる、純粋な関数のテスト（Node で動く） */

const pane = (id: string, extra: Partial<PaneNode> = {}): PaneNode => ({ type: "pane", id, ...extra });
const split = (type: SplitNode["type"], children: LayoutNode[], ratio: number[]): SplitNode => ({
  id: `split-${children.length}`,
  type,
  children,
  ratio,
});

test.describe("paneInfo", () => {
  test("a shell given by its full path is labelled by its file name", () => {
    expect(shellLabel("C:\\Program Files\\Git\\bin\\bash.exe")).toBe("BASH");
    expect(shellLabel("C:/tools/nu.exe")).toBe("NU");
    expect(shellLabel("wsl.exe")).toBe("WSL");
    expect(shellLabel("C:\\Windows\\System32\\cmd.exe")).toBe("CMD");
    expect(shellLabel(undefined)).toBe("SH");
  });

  test("titles: a meaningful one, then the directory, then the shell", () => {
    const state = { status: "running" as const, activity: false, bell: false };
    const node = pane("p", { shell: "cmd.exe", cwd: "C:\\work\\app" });
    expect(paneTitle(node, { ...state, title: "C:\\WINDOWS\\system32\\cmd.exe - ping host" })).toBe("ping host");
    expect(paneTitle(node, { ...state, title: "C:\\WINDOWS\\system32\\cmd.exe" })).toBe("app");
    expect(paneTitle(pane("p", { shell: "pwsh.exe" }), state)).toBe("PS7");
    // どのシェルでも、起動直後のタイトルは実行ファイルのパスになる
    expect(paneTitle(node, { ...state, title: "C:\\Program Files\\Git\\bin\\bash.exe" })).toBe("app");
    expect(paneTitle(node, { ...state, title: "vim setup.exe" })).toBe("vim setup.exe");
  });

  test("only the home directory itself becomes ~", () => {
    expect(shortenPath("C:\\Users\\demo\\src", "C:\\Users\\demo")).toBe("~\\src");
    expect(shortenPath("C:\\Users\\demo2", "C:\\Users\\demo")).toBe("C:\\Users\\demo2");
  });

  test("ratios and rectangles follow the tree", () => {
    const tree = split("horizontal", [pane("a"), split("horizontal", [pane("b"), pane("c")], [0.5, 0.5])], [0.5, 0.5]);
    expect(evenRatios(tree)).toEqual([1 / 3, 2 / 3]);
    expect(layoutRects(tree).map((r) => [r.id, r.x, r.w])).toEqual([["a", 0, 0.5], ["b", 0.5, 0.25], ["c", 0.75, 0.25]]);
  });
});

test.describe("win32-input-mode", () => {
  const key = (init: Partial<KeyLike>, modifiers: string[] = []): KeyLike => ({
    type: "keydown", keyCode: 0, code: "", key: "",
    ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, isComposing: false,
    getModifierState: (name) => modifiers.includes(name),
    ...init,
  });

  test("keys carry their code, text and modifiers", () => {
    expect(encodeWin32Key(key({ keyCode: 38, code: "ArrowUp", key: "ArrowUp" }))).toBe("\x1b[38;72;0;1;256;1_");
    expect(encodeWin32Key(key({ keyCode: 70, code: "KeyF", key: "f", altKey: true }))).toBe("\x1b[70;33;102;1;2;1_");
    expect(encodeWin32Key(key({ keyCode: 67, code: "KeyC", key: "c", ctrlKey: true }))).toBe("\x1b[67;46;3;1;8;1_");
    expect(encodeWin32Key(key({ keyCode: 65, code: "KeyA", key: "A" }, ["CapsLock"]))).toBe("\x1b[65;30;65;1;128;1_");
  });

  test("what is text rather than a key is left to xterm", () => {
    expect(encodeWin32Key(key({ keyCode: 229, code: "KeyA", key: "Process" }))).toBeNull();
    expect(encodeWin32Key(key({ keyCode: 65, code: "KeyA", key: "a", isComposing: true }))).toBeNull();
    expect(encodeWin32Key(key({ keyCode: 81, code: "KeyQ", key: "@", ctrlKey: true, altKey: true }, ["AltGraph"]))).toBeNull();
    expect(encodeWin32Key(key({ keyCode: 45, code: "Insert", key: "Insert", shiftKey: true }))).toBeNull();
    expect(encodeWin32Key(key({ keyCode: 17, code: "ControlRight", key: "Control", ctrlKey: true }))).toBeNull();
  });

  test("a release is sent only for a key whose press was sent", () => {
    const pressed = new PressedKeys();
    const down = key({ keyCode: 65, code: "KeyA", key: "a" });
    const up = { ...down, type: "keyup" };
    expect(pressed.take(up)).toBe("");
    pressed.take(down);
    expect(pressed.take(up)).toBe("\x1b[65;30;97;0;0;1_");
    pressed.take(down);
    pressed.clear();
    expect(pressed.take(up)).toBe("");
  });

  test("the mode is found among several", () => {
    expect(win32ModeChange([25, 9001], true)).toBe(true);
    expect(win32ModeChange([9001], false)).toBe(false);
    expect(win32ModeChange([25], true)).toBeUndefined();
  });
});

test("paths are quoted so that each shell reads one argument", () => {
  expect(quotePath("C:\\a.txt", "cmd.exe")).toBe("C:\\a.txt");
  expect(quotePath("C:\\a b", "cmd.exe")).toBe('"C:\\a b"');
  expect(quotePath("C:\\it's", "pwsh.exe")).toBe("'C:\\it''s'");
  expect(quotePath("C:\\it's", "bash.exe")).toBe("'C:\\it'\\''s'");
  // PowerShell は、文書から写した丸い引用符も引用符として読む
  expect(quotePath("C:\\it\u2019s", "pwsh.exe")).toBe("'C:\\it\u2019\u2019s'");
  expect(quotePath("C:\\\u201cdraft\u201d", "powershell.exe")).toBe("'C:\\\u201cdraft\u201d'");
  expect(quotePath("C:\\it\u2019s", "cmd.exe")).toBe("C:\\it\u2019s");
});

test("every shortcut is listed in the help", () => {
  const listed = new Set(SHORTCUT_GROUPS.flatMap((group) => group.items.flatMap((item) => item.keys)));
  expect(Object.values(KEYS).filter((keys) => !listed.has(keys))).toEqual([]);
});

test.describe("check-version", () => {
  let root: string;
  const write = (path: string, text: string) => writeFileSync(join(root, path), text);
  const check = (...args: string[]) => {
    try {
      execFileSync(process.execPath, [join(root, "scripts/check-version.mjs"), ...args], { stdio: "pipe" });
      return "ok";
    } catch {
      return "mismatch";
    }
  };

  test.beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "elecxterm-version-"));
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(root, "src-tauri"));
    copyFileSync("scripts/check-version.mjs", join(root, "scripts/check-version.mjs"));
    write("package.json", '{ "version": "1.2.3" }');
    write("package-lock.json", '{ "version": "1.2.3", "packages": { "": { "version": "1.2.3" } } }');
    write("src-tauri/tauri.conf.json", '{ "version": "1.2.3" }');
    write("src-tauri/Cargo.toml", '[package]\nname = "elecxterm"\nversion = "1.2.3"\n');
    write("src-tauri/Cargo.lock", '[[package]]\nname = "elecxterm"\nversion = "1.2.3"\n');
  });
  test.afterEach(() => rmSync(root, { recursive: true }));

  test("accepts matching files and tags only", () => {
    expect(check()).toBe("ok");
    expect(check("v1.2.3")).toBe("ok");
    expect(check("v1.2.4")).toBe("mismatch");
    // タグの名前が取れなかったのを、タグ無しと取り違えない
    expect(check("")).toBe("mismatch");
  });

  test("looks at both versions in package-lock.json", () => {
    write("package-lock.json", '{ "version": "1.2.3", "packages": { "": { "version": "1.2.2" } } }');
    expect(check()).toBe("mismatch");
  });

  test("reads the version of the package, not of a dependency", () => {
    write("src-tauri/Cargo.toml", '[dependencies.other]\nversion = "9.9.9"\n\n[package]\nname = "elecxterm"\nversion = "1.2.3"\n');
    expect(check()).toBe("ok");
    write("src-tauri/Cargo.toml", '[package]\nname = "elecxterm"\n\n[dependencies.other]\nversion = "1.2.3"\n');
    expect(check()).toBe("mismatch");
  });
});
