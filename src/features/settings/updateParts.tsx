import { ArrowRight } from "lucide-react";
import { useTranslation } from "react-i18next";

import { cn } from "../../lib/cn";

export function formatReleaseDate(
  raw: string | undefined,
  language: string,
): string | null {
  if (!raw?.trim()) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  try {
    return new Intl.DateTimeFormat(language, {
      year: "numeric",
      month: "long",
      day: "numeric",
    }).format(parsed);
  } catch {
    return null;
  }
}

/**
 * "Current v1.10.0 → New v1.11.0" as two labelled cells. The row follows the
 * reading direction (the arrow flips in RTL) while each version string stays
 * LTR so "1.10.0" never renders reversed.
 */
export function VersionCompare({
  from,
  to,
  className,
}: {
  from: string | null | undefined;
  to: string;
  className?: string;
}) {
  const { t } = useTranslation();

  return (
    <div
      className={cn(
        "grid grid-cols-[1fr_auto_1fr] items-center gap-3 rounded-lg border border-line bg-surface-soft px-3.5 py-2.5",
        className,
      )}
    >
      <div className="flex min-w-0 flex-col items-start gap-0.5">
        <span className="text-[0.6875rem] text-fg-muted">{t("update_current_version")}</span>
        <span dir="ltr" className="max-w-full truncate text-sm text-fg-soft tnum">
          {from ? `v${from}` : "—"}
        </span>
      </div>
      <span className="flex size-7 items-center justify-center rounded-full bg-accent-soft text-accent">
        <ArrowRight size={14} className="rtl:rotate-180" aria-hidden="true" />
      </span>
      <div className="flex min-w-0 flex-col items-end gap-0.5">
        <span className="text-[0.6875rem] text-fg-muted">{t("update_new_version")}</span>
        <span dir="ltr" className="max-w-full truncate text-sm font-semibold text-accent tnum">
          v{to}
        </span>
      </div>
    </div>
  );
}
