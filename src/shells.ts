import { KEYS } from "./keymap";
import { shellKind, shellLabel } from "./services/paneInfo";

/** 起動するシェル。ほかの場所に実行ファイル名を直接書かず、ここを参照する */
export const DEFAULT_SHELL = "cmd.exe";
export const PWSH_SHELL = "pwsh.exe";

export interface ShellChoice {
  id: string;
  shell: string;
  label: string;
  /** 既定のシェルなら、新しいタブのショートカット */
  shortcut?: string;
}

/** 貼り付けたとき、そのままでは 1 つの引数として読まれない文字を含むパス */
const NEEDS_QUOTES = /[\s&()[\]{}^;,='`"+!%#$@~]/;

/** パスを、そのシェルで 1 つの引数として読まれる形にする */
export function quotePath(path: string, shell?: string): string {
  switch (shellKind(shell)) {
    case "cmd":
      return NEEDS_QUOTES.test(path) ? `"${path}"` : path;
    // 二重引用符の中では $ が展開される
    case "pwsh":
    case "powershell":
      return NEEDS_QUOTES.test(path) ? `'${path.replace(/'/g, "''")}'` : path;
    // bash などでは、引用符が無いと \ が消える
    default:
      return `'${path.replace(/'/g, "'\\''")}'`;
  }
}

/** ペインのシェルと同じシェルで分割するショートカット（無ければ undefined） */
export function splitShortcuts(shell?: string): { right?: string; down?: string } {
  switch (shellKind(shell)) {
    case "cmd":
      return { right: KEYS.splitRightCmd, down: KEYS.splitDownCmd };
    case "pwsh":
      return { right: KEYS.splitRightPwsh, down: KEYS.splitDownPwsh };
    default:
      return {};
  }
}

/** 新しいタブで選べるシェル。既定が cmd / PowerShell 以外なら、それも並べる（メニューとパレットで共有） */
export function shellChoices(defaultShell: string): ShellChoice[] {
  const choices: ShellChoice[] = [
    { id: "new-tab", shell: DEFAULT_SHELL, label: "Command Prompt" },
    { id: "new-tab-pwsh", shell: PWSH_SHELL, label: "PowerShell" },
  ];
  if (!choices.some((c) => c.shell === defaultShell)) {
    choices.push({ id: "new-tab-custom", shell: defaultShell, label: shellLabel(defaultShell) });
  }
  return choices.map((c) => (c.shell === defaultShell ? { ...c, shortcut: KEYS.newTab } : c));
}
