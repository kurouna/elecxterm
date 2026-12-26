import { Tab, TabColor } from "./types";

/** タブ識別色の色相。帯や丸の彩度・明度はテーマ共通、文字の明度だけはテーマごとに変える（index.css） */
const HUES: Record<TabColor, number> = {
  red: 0,
  orange: 28,
  yellow: 46,
  green: 145,
  teal: 178,
  blue: 215,
  purple: 265,
  pink: 325,
};

/** 未指定のタブの色相は並び順から自動で割り当てる */
const tabHue = (tab: Tab, index: number) => (tab.color ? HUES[tab.color] : (index * 47 + 230) % 360);

/** タブの識別色（CSS の色文字列） */
export function tabAccent(tab: Tab, index: number): string {
  return `hsl(${tabHue(tab, index)} 72% 60%)`;
}

/** タブの識別色で書く文字の色。背景の上で読める明るさにする */
export function tabTextColor(tab: Tab, index: number): string {
  return `hsl(${tabHue(tab, index)} 72% var(--tab-text-lightness))`;
}

export function colorSwatch(color: TabColor): string {
  return `hsl(${HUES[color]} 72% 60%)`;
}
