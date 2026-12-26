import { KEYS } from "./keymap";
import { shellLabel } from "./services/paneInfo";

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
