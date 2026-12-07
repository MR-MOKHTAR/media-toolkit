import { Minus, Plus } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { TextInput } from "../../../components/ui/TextInput";
import { formatPreciseTimecode, parseTimecode } from "../../../lib/format";

interface TimeFieldProps {
  label: string;
  value: number;
  min: number;
  max: number;
  onCommit: (seconds: number) => void;
}

export function TimeField({ label, value, min, max, onCommit }: TimeFieldProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<string | null>(null);
  const commit = (seconds: number) => onCommit(Math.max(min, Math.min(max, seconds)));

  const stepButton = (delta: -1 | 1) => {
    const Icon = delta < 0 ? Minus : Plus;
    const title = t(delta < 0 ? "trim_decrease" : "trim_increase");
    return (
      <button
        type="button"
        title={title}
        aria-label={`${label} — ${title}`}
        disabled={delta < 0 ? value <= min : value >= max}
        onClick={() => commit(value + delta)}
        className="grid size-8 shrink-0 place-items-center rounded-md border border-line bg-surface text-fg-soft hover:enabled:bg-surface-hover disabled:opacity-disabled"
      >
        <Icon size={15} />
      </button>
    );
  };

  return (
    <div className="flex items-center gap-2 text-xs text-fg-muted">
      <span>{label}</span>
      <div dir="ltr" className="flex items-center gap-1">
        {stepButton(-1)}
        <TextInput
          aria-label={label}
          dir="ltr"
          size="sm"
          className="w-28 text-center tnum"
          data-own-escape=""
          value={draft ?? formatPreciseTimecode(value)}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => {
            if (draft === null) return;
            const parsed = parseTimecode(draft);
            if (parsed !== null) commit(parsed);
            setDraft(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
            if (event.key === "Escape") {
              event.stopPropagation();
              setDraft(null);
            }
          }}
        />
        {stepButton(1)}
      </div>
    </div>
  );
}
