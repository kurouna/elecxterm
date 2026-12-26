/** レイアウトツリーのノード型 */
export type LayoutNode = PaneNode | SplitNode;

/** 単一ペインのノード */
export interface PaneNode {
  type: "pane";
  id: string;
  /** 起動ディレクトリ。保存時にはシェル統合で追跡した最新の cwd に更新される */
  cwd?: string;
  shell?: string;
}

/** 分割ノード（horizontal = 左右に並ぶ / vertical = 上下に並ぶ） */
export interface SplitNode {
  id: string;
  type: "horizontal" | "vertical";
  children: LayoutNode[];
  ratio: number[];
}

/** タブ情報 */
export interface Tab {
  id: string;
  name: string;
  /** ユーザーが明示的に名前を付けたか。false の間はアクティブペインのタイトルを表示する */
  renamed?: boolean;
  layout: LayoutNode;
  activePaneId: string;
  /** アクティブペインを最大化表示しているか（tmux の zoom 相当） */
  zoomed?: boolean;
  /** ユーザーが付けたタブの識別色。未指定ならタブの順番から自動で決める */
  color?: TabColor;
}

export const TAB_COLORS = ["red", "orange", "yellow", "green", "teal", "blue", "purple", "pink"] as const;
export type TabColor = (typeof TAB_COLORS)[number];

export type CursorStyle = "bar" | "block" | "underline";
export type DimLevel = "off" | "subtle" | "strong";
/** ウィンドウの背景素材。mica / tabbed（Mica Alt）は Windows 11 のみ */
export type WindowMaterial = "solid" | "mica" | "tabbed";

/** 端末の見た目に関する設定（設定パネルで変更し、永続化する） */
export interface Preferences {
  cursorStyle: CursorStyle;
  cursorBlink: boolean;
  /** 非アクティブペインを沈める強さ */
  dimInactive: DimLevel;
  lineHeight: number;
  /** 端末の配色プリセット ID（src/theme.ts の TERMINAL_SCHEMES） */
  colorScheme: string;
  windowMaterial: WindowMaterial;
  /** この秒数以上かかったコマンドの完了を通知する（0 = 通知しない） */
  notifyAfterSeconds: number;
  /** 新しいタブで起動するシェル（実行ファイル名またはパス） */
  defaultShell: string;
  /** 選択してマウスを離したら自動でコピーする */
  copyOnSelect: boolean;
  /** 複数行の貼り付けを確認する（貼った行がそのまま実行されるため） */
  warnMultilinePaste: boolean;
  /** 遡れる行数 */
  scrollback: number;
}

/** ペインのステータス */
export type PaneStatus = "starting" | "running" | "exited" | "error";

/** コマンドパレットのアイテム */
export interface CommandItem {
  id: string;
  label: string;
  description?: string;
  shortcut?: string;
  action: () => void;
  category?: string;
  /** 検索用の追加キーワード（表示はしない） */
  keywords?: string;
}
