import { useMemo } from "react";
import { CommandItem, Tab } from "../types";
import { collectPanes, paneTitle, shortenPath, tabTitle } from "../services/paneInfo";
import { useAllPaneStates } from "./usePaneState";

/** 検索語があるときだけ出すカテゴリ（ペイン・タブへのジャンプは件数が多く常時は邪魔） */
export const GOTO_CATEGORY = "Go to";

export interface GotoSource {
  tabs: Tab[];
  homeDir?: string;
  onSelectTab: (tabId: string) => void;
  onFocusPane: (paneId: string) => void;
}

/** ペイン・タブへのジャンプ項目 */
export function useGotoCommands({ tabs, homeDir, onSelectTab, onFocusPane }: GotoSource): CommandItem[] {
  const states = useAllPaneStates();
  return useMemo(
    () =>
      tabs.flatMap((tab, tabIndex) => {
        const label = tabTitle(tab, states);
        const panes = collectPanes(tab.layout);
        const tabItem: CommandItem = {
          id: `goto-tab-${tab.id}`,
          label: `Tab ${tabIndex + 1}: ${label}`,
          description: `${panes.length} pane${panes.length > 1 ? "s" : ""}`,
          category: GOTO_CATEGORY,
          shortcut: tabIndex < 9 ? `Ctrl+Alt+${tabIndex + 1}` : undefined,
          action: () => onSelectTab(tab.id),
        };
        const paneItems = panes.map((pane): CommandItem => {
          const state = states[pane.id];
          const cwd = state?.cwd ?? pane.cwd;
          return {
            id: `goto-pane-${pane.id}`,
            label: `${paneTitle(pane, state)} — ${label}`,
            description: shortenPath(cwd, homeDir),
            keywords: `${cwd ?? ""} ${state?.title ?? ""} ${pane.shell ?? ""}`,
            category: GOTO_CATEGORY,
            action: () => onFocusPane(pane.id),
          };
        });
        return [tabItem, ...(panes.length > 1 ? paneItems : [])];
      }),
    [tabs, states, homeDir, onSelectTab, onFocusPane]
  );
}
