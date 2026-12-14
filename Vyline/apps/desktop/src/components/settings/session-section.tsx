import { tr as uiText, getIntlLocale } from "@/i18n";
import { useState, useEffect } from "react";
import { api } from "@/api/client";
import { useStore } from "@/lib/store";
import { cn } from "@/lib/utils";
import type { AccountSettings, SavedSession } from "@vyline/types";
import { Row, Card, Section } from "@/components/settings/shared";

const SECONDS_PER_HOUR = 3600;
const SECONDS_PER_DAY = 24 * SECONDS_PER_HOUR;
const TOKEN_REFRESH_PRESETS = [
  30 * SECONDS_PER_DAY,
  7 * SECONDS_PER_DAY,
  3 * SECONDS_PER_DAY,
  SECONDS_PER_DAY,
  6 * SECONDS_PER_HOUR,
  SECONDS_PER_HOUR,
];

function formatTokenLead(seconds: number, locale: string): string {
  const wholeDays = seconds >= SECONDS_PER_DAY && seconds % SECONDS_PER_DAY === 0;
  const amount = Math.round(seconds / (wholeDays ? SECONDS_PER_DAY : SECONDS_PER_HOUR));
  if (locale === "ja") return `${amount}${wholeDays ? "日" : "時間"}`;
  return new Intl.NumberFormat(locale, {
    style: "unit",
    unit: wholeDays ? "day" : "hour",
    unitDisplay: "long",
  }).format(amount);
}

function formatTokenSchedule(timestamp: number, locale: string): string {
  const date = new Date(timestamp);
  const absolute = date.toLocaleString(getIntlLocale(), {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  const diff = timestamp - Date.now();
  if (diff <= 0) return uiText("{{time}}（次回の監視・起動時に更新）", { time: absolute });
  const days = Math.floor(diff / 86_400_000);
  const hours = Math.max(1, Math.floor(diff / 3_600_000));
  const relative = new Intl.RelativeTimeFormat(locale).format(
    days >= 1 ? days : hours,
    days >= 1 ? "day" : "hour",
  );
  return uiText("{{time}}（約{{relative}}）", { time: absolute, relative });
}

interface BackgroundSyncState {
  enabled: boolean;
  cronProvisioned: boolean;
  cronExpression: string;
  lastSyncAt: string | null;
}

export function SessionSection() {
  const accountId = useStore((s) => s.accountId);
  const selfMid = useStore((s) => s.self.mid);
  const [accountSettings, setAccountSettings] = useState<AccountSettings | null>(null);
  const [session, setSession] = useState<SavedSession | null>(null);
  const [sessionLoadError, setSessionLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const [bgSync, setBgSync] = useState<BackgroundSyncState | null>(null);
  const [bgSaving, setBgSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void api.settings
      .backgroundSync()
      .then((res) => {
        if (!cancelled && res.ok) {
          setBgSync({
            enabled: res.enabled,
            cronProvisioned: res.cronProvisioned,
            cronExpression: res.cronExpression,
            lastSyncAt: res.lastSyncAt,
          });
        }
      })
      .catch(() => {
        // Non-Edge backend without background-sync endpoint: hide Edge cost-control card.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    setSessionLoadError(null);
    void api.auth
      .sessions()
      .then(async (res) => {
        if (cancelled) return;
        if (!res.ok) {
          setSessionLoadError(uiText("セッション情報の読み込みに失敗しました"));
          return;
        }
        const current = res.sessions.find((item) => item.accountId === accountId) ?? null;
        setSession(current);
        const mid = current?.mid ?? selfMid;
        if (!mid) return;
        const settingsRes = await api.settings.account(mid);
        if (!cancelled && settingsRes.ok) setAccountSettings(settingsRes.settings);
      })
      .catch(() => {
        if (!cancelled) {
          setSessionLoadError(uiText("セッション情報の読み込みに失敗しました"));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [accountId, selfMid]);

  const toggleBackgroundSync = async () => {
    if (!bgSync || bgSaving) return;
    const nextEnabled = !bgSync.enabled;
    setBgSaving(true);
    setStatus(null);
    try {
      const res = await api.settings.setBackgroundSync(nextEnabled);
      if (!res.ok) throw new Error(res.error ?? uiText("常駐同期の設定保存に失敗しました"));
      setBgSync({
        enabled: res.enabled,
        cronProvisioned: res.cronProvisioned,
        cronExpression: res.cronExpression,
        lastSyncAt: res.lastSyncAt,
      });
      setStatus({
        kind: "success",
        text: res.enabled
          ? res.cronProvisioned
            ? uiText("バックグラウンド常駐同期を ON にしました")
            : uiText(
                "常駐同期設定を ON に保存しました（配備側で enable_background_sync = true を有効にするまで Cron は実行されません）",
              )
          : uiText("バックグラウンド常駐同期を OFF にしました（待機コストゼロ）"),
      });
    } catch (error) {
      setStatus({
        kind: "error",
        text: error instanceof Error ? error.message : uiText("常駐同期の設定保存に失敗しました"),
      });
    } finally {
      setBgSaving(false);
    }
  };

  const saveRefreshLead = async (seconds: number) => {
    const mid = session?.mid ?? selfMid;
    if (!mid || !accountSettings || saving) return;
    setSaving(true);
    setStatus(null);
    try {
      const res = await api.settings.saveAccount(mid, {
        auth: { ...accountSettings.auth, tokenRefreshLeadSeconds: seconds },
      });
      if (!res.ok) throw new Error(uiText("設定の保存に失敗しました"));
      setAccountSettings(res.settings);
      setStatus({ kind: "success", text: uiText("自動更新タイミングを保存しました") });
    } catch (error) {
      setStatus({
        kind: "error",
        text: error instanceof Error ? error.message : uiText("設定の保存に失敗しました"),
      });
    } finally {
      setSaving(false);
    }
  };

  const language = getIntlLocale();
  const locale = language === "en" || language === "th" ? language : "ja";
  const leadSeconds = accountSettings?.auth.tokenRefreshLeadSeconds ?? 7 * SECONDS_PER_DAY;
  const lead = formatTokenLead(leadSeconds, locale);
  const plannedRefreshAt = session?.tokenRefreshAt
    ? session.tokenRefreshAt - leadSeconds * 1000
    : null;

  return (
    <Section
      title={uiText("ログイン・セッション")}
      desc={uiText("LINE の access token を再ログインなしで安全に更新するタイミングを管理します")}
    >
      {sessionLoadError && (
        <p
          role="alert"
          className="mb-3 rounded-xl border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-500 dark:text-red-300"
        >
          {sessionLoadError}
        </p>
      )}
      <Card>
        <div className="py-4">
          <p className="text-sm font-medium">{uiText("Access token の自動更新")}</p>
          <p className="mt-1 text-xs leading-relaxed text-[var(--vy-text-dim)]">
            {uiText(
              "Vyline を常時起動していなくても、起動時に期限を確認します。選んだ余裕幅に入っていれば、保存済み refresh token で先に更新してからセッションを復元します。",
            )}{" "}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            {TOKEN_REFRESH_PRESETS.map((seconds) => (
              <button
                key={seconds}
                type="button"
                disabled={saving || !accountSettings}
                onClick={() => void saveRefreshLead(seconds)}
                className={cn(
                  "rounded-xl border px-3.5 py-2 text-[13px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                  leadSeconds === seconds
                    ? "border-[var(--vy-accent)] bg-[color-mix(in_oklab,var(--vy-accent)_14%,transparent)] text-[var(--vy-accent)]"
                    : "border-[var(--vy-border)] hover:bg-[var(--vy-surface-2)]",
                )}
              >
                {uiText("{{duration}}前", { duration: formatTokenLead(seconds, locale) })}
              </button>
            ))}
          </div>
        </div>
        <Row
          title={uiText("現在の設定")}
          desc={uiText("LINE の更新目安の{{duration}}前から更新を試します", { duration: lead })}
        >
          <span className="text-xs font-medium text-[var(--vy-text)]">
            {TOKEN_REFRESH_PRESETS.includes(leadSeconds)
              ? uiText("{{duration}}前", { duration: lead })
              : uiText("カスタム")}
          </span>
        </Row>
        <Row
          title={uiText("次回の更新目安")}
          desc={uiText("LINE が返した更新時刻と現在の設定から算出した目安です")}
        >
          <span className="max-w-[260px] text-right text-xs text-[var(--vy-text-dim)]">
            {plannedRefreshAt
              ? formatTokenSchedule(plannedRefreshAt, locale)
              : uiText("更新時刻をまだ取得できていません")}
          </span>
        </Row>
        <Row
          title={uiText("自動更新の状態")}
          desc={uiText("端末認証が LINE 側で解除された場合のみ、再ログインが必要です")}
        >
          <span className="text-xs font-medium">
            {session?.hasRefreshToken ? uiText("自動更新できます") : uiText("refresh token 未保存")}
          </span>
        </Row>
      </Card>
      {bgSync && (
        <div className="mt-4">
          <Card>
            <Row
              title={uiText("常駐バックグラウンド同期（Edge）")}
              desc={uiText(
                "OFF にするとブラウザを閉じている間の定期実行が止まり、待機コストがゼロになります。画面を開いている間は自動で新着同期されます。",
              )}
            >
              <button
                type="button"
                role="switch"
                aria-label={uiText("常駐バックグラウンド同期の切り替え")}
                aria-checked={bgSync.enabled}
                disabled={bgSaving}
                onClick={() => void toggleBackgroundSync()}
                className={cn(
                  "relative inline-flex h-6 w-11 items-center rounded-full transition-colors disabled:opacity-50",
                  bgSync.enabled ? "bg-[var(--vy-accent)]" : "bg-[var(--vy-border)]",
                )}
              >
                <span
                  className={cn(
                    "inline-block h-4 w-4 transform rounded-full bg-white transition-transform",
                    bgSync.enabled ? "translate-x-6" : "translate-x-1",
                  )}
                />
              </button>
            </Row>
            <Row
              title={uiText("Cron スケジュール状態")}
              desc={
                bgSync.cronProvisioned
                  ? uiText("配備側で定期トリガーが有効です（{{cron}}）", {
                      cron: bgSync.cronExpression,
                    })
                  : uiText(
                      "配備設定の enable_background_sync が OFF のため Cron トリガー未作成です（コスト最小設定）。タブを閉じた状態で定期同期を動かすには、配備設定でも enable_background_sync = true を有効にしてください。",
                    )
              }
            >
              <span className="text-xs font-medium text-[var(--vy-text-dim)]">
                {bgSync.cronProvisioned ? bgSync.cronExpression : uiText("未作成 (OFF)")}
              </span>
            </Row>
            <Row
              title={uiText("最終バックグラウンド同期")}
              desc={uiText("定期同期が最後に完了した時刻です")}
            >
              <span className="text-xs text-[var(--vy-text-dim)]">
                {bgSync.lastSyncAt
                  ? new Date(bgSync.lastSyncAt).toLocaleString(getIntlLocale())
                  : uiText("未実行")}
              </span>
            </Row>
            {bgSync.enabled && !bgSync.cronProvisioned && (
              <p
                role="status"
                className="my-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs leading-relaxed text-amber-700 dark:text-amber-300"
              >
                {uiText(
                  "この設定は ON ですが、配備側の enable_background_sync が OFF のためタブを閉じた状態での定期実行は行われません。",
                )}
              </p>
            )}
          </Card>
        </div>
      )}
      {status && (
        <p
          role={status.kind === "error" ? "alert" : "status"}
          aria-live={status.kind === "error" ? "assertive" : "polite"}
          className={cn(
            "mt-3 text-xs",
            status.kind === "error"
              ? "text-red-600 dark:text-red-300"
              : "text-[var(--vy-text-dim)]",
          )}
        >
          {status.text}
        </p>
      )}
    </Section>
  );
}
