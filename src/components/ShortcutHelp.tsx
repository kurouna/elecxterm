import { Keyboard, X } from "lucide-react";
import { SHORTCUT_GROUPS } from "../keymap";
import { IconButton, Kbd, Overlay, PANEL_CLASS } from "./ui";

interface ShortcutHelpProps {
  open: boolean;
  onClose: () => void;
}

/** キーボードショートカットの一覧（Ctrl+Shift+?） */
export function ShortcutHelp({ open, onClose }: ShortcutHelpProps) {
  return (
    <Overlay open={open} onClose={onClose} onEnter={onClose} align="center" label="Keyboard shortcuts" width={860}>
      <div className={PANEL_CLASS}>
        <div className="flex items-center gap-2 border-b border-border-dim px-5 py-3">
          <Keyboard size={16} className="text-accent" />
          <span className="text-[14px] font-semibold text-tx-primary">Keyboard shortcuts</span>
          <span className="ml-auto text-[11px] text-tx-muted">
            Everything is also searchable in the command palette
          </span>
          <IconButton label="Close" shortcut="Esc" onClick={onClose}>
            <X size={14} />
          </IconButton>
        </div>
        <div tabIndex={0} className="grid max-h-[70vh] grid-cols-1 gap-x-8 gap-y-5 overflow-y-auto px-5 py-4 md:grid-cols-2">
          {SHORTCUT_GROUPS.map((group) => (
            <section key={group.title}>
              <h3 className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-tx-muted">{group.title}</h3>
              <ul>
                {group.items.map((item) => (
                  <li key={item.label} className="flex items-center justify-between gap-3 border-b border-border-dim/60 py-1.5 text-[12.5px] text-tx-secondary last:border-0">
                    <span>{item.label}</span>
                    <span className="flex flex-wrap justify-end gap-1.5">
                      {item.keys.map((k) =>
                        k.includes("+") ? <Kbd key={k} keys={k} /> : <span key={k} className="text-[11px] text-tx-muted">{k === "Enter" ? <Kbd keys="Enter" /> : k}</span>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </div>
    </Overlay>
  );
}
