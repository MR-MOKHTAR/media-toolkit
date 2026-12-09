import { useTranslation } from "react-i18next";
import { SectionLabel } from "../components/ui/Card";
import { Segmented, type SegmentedOption } from "../components/ui/Segmented";
import { cn } from "../lib/cn";
import { AUDIO_BITRATES, frequentChoices, preferences } from "./audioPreferences";

export function AudioFormats<T extends string>({ label, value, options, onChange }: {
  label: string;
  value: T;
  options: SegmentedOption<T>[];
  onChange: (next: T) => void;
}) {
  const { t } = useTranslation();
  const frequent = frequentChoices<string>(
    preferences().recent.map((choice) => choice.format),
    options.filter((option) => !option.disabled).map((option) => option.value),
  );
  return (
    <Segmented
      minOptionWidth="4.75rem"
      label={label}
      value={value}
      onChange={onChange}
      options={options.map((option) => ({
        ...option,
        badge: frequent.includes(option.value) ? t("audio_usual") : undefined,
      }))}
    />
  );
}

export function AudioBitrate({ value, onChange, ceiling = null, allowAuto = true, className }: {
  value: number;
  onChange: (rate: number) => void;
  ceiling?: number | null;
  allowAuto?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const rates = AUDIO_BITRATES.filter((rate) => ceiling === null || rate <= ceiling);
  if (!allowAuto && !rates.length) rates.push(AUDIO_BITRATES[0]);
  const frequent = frequentChoices(preferences().recent.map((choice) => choice.bitrateKbps), rates);
  const options = rates.map((rate) => ({
    value: String(rate),
    label: `${rate}k`,
    badge: frequent.includes(rate) ? t("audio_usual") : undefined,
  }));
  if (allowAuto) options.unshift({ value: "0", label: t("audio_bitrate_auto"), badge: undefined });
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      <SectionLabel>{t("audio_bitrate")}</SectionLabel>
      <Segmented
        label={t("audio_bitrate")}
        value={String(value)}
        onChange={(rate) => onChange(Number(rate))}
        minOptionWidth="4.75rem"
        options={options}
      />
      {value > 0 && value <= 64 && <p className="text-xs text-fg-muted">{t("audio_mono_hint")}</p>}
    </div>
  );
}
