import { AlertTriangle, ClipboardPaste } from "lucide-react";
import { DialogFooter, Overlay, PANEL_CLASS } from "./ui";

export interface ConfirmRequest {
  title: string;
  message: string;
  /** 補足として等幅で並べる項目（実行中のコマンドなど） */
  items?: string[];
  confirmLabel: string;
  /** 何かを止める・失う操作か（既定）、それ以外の確認か */
  tone?: "danger" | "neutral";
  onConfirm: () => void;
}

interface ConfirmDialogProps {
  request: ConfirmRequest | null;
  onClose: () => void;
}

/** 確認ダイアログ。最初は実行ボタンにフォーカスがあり、Enter はフォーカス中のボタンを押す */
export function ConfirmDialog({ request, onClose }: ConfirmDialogProps) {
  const danger = request?.tone !== "neutral";
  const confirm = () => {
    onClose();
    request?.onConfirm();
  };

  return (
    <Overlay open={request !== null} onClose={onClose} onEnter={confirm} align="center" label={request?.title ?? "Confirm"} zIndex={1050} width={440}>
      <div className={PANEL_CLASS}>
        <div className="flex gap-3 px-5 pb-3 pt-4">
          {danger ? (
            <AlertTriangle size={18} className="mt-0.5 shrink-0 text-warning" />
          ) : (
            <ClipboardPaste size={18} className="mt-0.5 shrink-0 text-accent" />
          )}
          <div className="min-w-0">
            <div className="text-[13.5px] font-semibold text-tx-primary">{request?.title}</div>
            <div className="mt-1 text-[12.5px] text-tx-secondary">{request?.message}</div>
            {request?.items && request.items.length > 0 && (
              <ul className="mt-2 space-y-1">
                {request.items.map((item, i) => (
                  <li key={i} className="truncate rounded bg-bg-main px-2 py-1 font-mono text-[11.5px] text-tx-primary">
                    {item}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
        <DialogFooter confirmLabel={request?.confirmLabel} onConfirm={confirm} onCancel={onClose} danger={danger} autoFocus />
      </div>
    </Overlay>
  );
}
