import { useState, useEffect } from "react";
import { DialogFooter, Overlay, PANEL_CLASS } from "./ui";

export interface PromptRequest {
  title: string;
  description?: string;
  placeholder?: string;
  defaultValue?: string;
  confirmLabel: string;
  onSubmit: (value: string) => void;
}

interface PromptProps {
  request: PromptRequest | null;
  onClose: () => void;
}

/** 1 行入力のダイアログ（タブ名の変更に使う） */
export function Prompt({ request, onClose }: PromptProps) {
  const [value, setValue] = useState("");

  useEffect(() => {
    if (request) setValue(request.defaultValue ?? "");
  }, [request]);

  const submit = () => {
    request?.onSubmit(value);
    onClose();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // IME 変換確定の Enter を送信として扱わない（日本語入力での誤送信防止）
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      submit();
    }
  };

  return (
    <Overlay open={request !== null} onClose={onClose} label={request?.title ?? "Prompt"} width={560}>
      <div className={PANEL_CLASS}>
        <div className="px-5 pb-1 pt-4">
          <div className="text-[13.5px] font-semibold text-tx-primary">{request?.title}</div>
          {request?.description && <div className="mt-0.5 text-[12px] text-tx-muted">{request.description}</div>}
        </div>
        <div className="px-5 py-3">
          <input
            autoFocus
            onFocus={(e) => e.currentTarget.select()}
            type="text"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={request?.placeholder}
            spellCheck={false}
            aria-label={request?.title}
            className="h-9 w-full rounded-lg border border-border-strong bg-bg-main px-3 font-mono text-[13px] text-tx-primary outline-none focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-dim)] placeholder:text-tx-muted"
          />
        </div>
        <DialogFooter confirmLabel={request?.confirmLabel} onConfirm={submit} onCancel={onClose} />
      </div>
    </Overlay>
  );
}
