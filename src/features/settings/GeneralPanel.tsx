import { useEffect, useState } from "react";
import { Loader2, Moon, RefreshCw, Sun } from "lucide-react";
import { useTranslation } from "react-i18next";

import { Button } from "../../components/ui/Button";
import { Card, SectionLabel } from "../../components/ui/Card";
import { CheckRow } from "../../components/ui/CheckRow";
import { Segmented } from "../../components/ui/Segmented";
import {
  LANGUAGES,
  type AppLanguage,
  type EffectsLevel,
} from "../../hooks/useAppPreferences";
import { useAppUpdate } from "../../hooks/useAppUpdate";
import { APP_VERSION } from "../../lib/appVersion";
import * as ipc from "../../lib/ipc";
import type { TraySettings } from "../jobs/types";

interface Props {
  darkMode: boolean;
  onToggleTheme: () => void;
  language: AppLanguage;
  onLanguageChange: (language: AppLanguage) => void;
  effects: EffectsLevel;
  onEffectsChange: (effects: EffectsLevel) => void;
}

export function GeneralPanel({
  darkMode,
  onToggleTheme,
  language,
  onLanguageChange,
  effects,
  onEffectsChange,
}: Props) {
  const { t } = useTranslation();
  const [tray, setTray] = useState<TraySettings | null>(null);
  const {
    currentVersion,
    checking,
    installing,
    availableVersion,
    autoCheck,
    checkForUpdate,
    openDialog,
    setAutoCheck,
  } = useAppUpdate();
  const displayVersion = APP_VERSION || currentVersion || "—";

  useEffect(() => {
    let cancelled = false;
    void ipc
      .getTraySettings()
      .then((settings) => {
        if (!cancelled) setTray(settings);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <>
      <section className="flex flex-col gap-2">
        <SectionLabel>{t("appearance")}</SectionLabel>
        <Segmented
          label={t("appearance")}
          value={darkMode ? "dark" : "light"}
          onChange={(value) => {
            if ((value === "dark") !== darkMode) onToggleTheme();
          }}
          options={[
            { value: "light", label: t("theme_light"), icon: <Sun size={16} /> },
            { value: "dark", label: t("theme_dark"), icon: <Moon size={16} /> },
          ]}
        />
      </section>

      <section className="flex flex-col gap-2">
        <SectionLabel>{t("language")}</SectionLabel>
        <Segmented
          label={t("language")}
          value={language}
          onChange={(value) => onLanguageChange(value as AppLanguage)}
          options={LANGUAGES.map(({ value, label }) => ({ value, label }))}
        />
      </section>

      <CheckRow
        control="switch"
        label={t("effects")}
        hint={t("effects_lite_hint")}
        checked={effects !== "off"}
        onChange={(enabled) => onEffectsChange(enabled ? "lite" : "off")}
      />

      <CheckRow
        control="switch"
        label={t("close_to_tray")}
        hint={tray && !tray.available ? t("close_to_tray_unavailable") : t("close_to_tray_hint")}
        checked={tray?.closeToTray ?? true}
        disabled={!tray?.available}
        onChange={(enabled) => void ipc.setCloseToTray(enabled).then(setTray).catch(() => undefined)}
      />

      <section className="flex flex-col gap-3 border-t border-line pt-5">
        <SectionLabel>{t("updates_section")}</SectionLabel>

        <Card
          padding="sm"
          className="flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex flex-wrap items-center gap-2 text-sm text-fg">
            <span>{t("app_version", { version: displayVersion })}</span>
            {availableVersion && (
              <button
                type="button"
                onClick={openDialog}
                className="rounded-full bg-accent-soft px-2 py-0.5 text-xs font-medium text-accent transition-opacity hover:opacity-80"
              >
                {t("update_available_badge", { version: availableVersion })}
              </button>
            )}
          </div>

          <Button
            variant="secondary"
            size="sm"
            disabled={checking || installing}
            icon={
              checking ? (
                <Loader2 size={14} className="animate-spin" />
              ) : (
                <RefreshCw size={14} />
              )
            }
            onClick={() => void checkForUpdate({ manual: true })}
          >
            {checking ? t("update_checking") : t("update_check_now")}
          </Button>
        </Card>

        <CheckRow
          control="switch"
          label={t("update_auto_check")}
          hint={t("update_auto_check_hint")}
          checked={autoCheck}
          onChange={setAutoCheck}
        />
      </section>
    </>
  );
}
