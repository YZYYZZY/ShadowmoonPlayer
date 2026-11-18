import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  BACKEND_EN,
  COMMON_EN,
  getPrefs,
  localeTag,
  setLocale,
  setTheme,
  subscribe,
  translate,
  translateDynamic,
  type Dict,
  type ThemeMode,
  type Vars,
} from "../../../../packages/i18n/prefs";

/** Player 专属文案：key 为中文原文，value 为英文。 */
const PLAYER_EN: Dict = {
  // 空状态与打开
  "把视频或音频拖进窗口": "Drop a video or audio file here",
  "支持 MP4 / WebM / MKV / MP3 / FLAC，具体取决于系统解码器":
    "MP4 / WebM / MKV / MP3 / FLAC — depends on system codecs",
  "打开文件": "Open file",
  "没有可播放的文件": "Nothing to play",

  // 控制条
  "播放": "Play",
  "暂停": "Pause",
  "上一个": "Previous",
  "下一个": "Next",
  "音量": "Volume",
  "静音": "Mute",
  "取消静音": "Unmute",
  "全屏": "Fullscreen",
  "退出全屏": "Exit fullscreen",
  "倍速": "Speed",
  "快进 5 秒": "Forward 5s",
  "后退 5 秒": "Back 5s",

  // 播放列表
  "播放列表": "Playlist",
  "调节": "Tune",
  "暂无播放列表": "Playlist is empty",
  "同目录 {n} 个文件": "{n} files in this folder",

  // 画面与声音
  "亮度": "Brightness",
  "对比度": "Contrast",
  "饱和度": "Saturation",
  "增益": "Gain",
  "重置": "Reset",
  "画面与声音": "Picture & sound",

  // 循环与字幕
  "A-B 循环": "A–B loop",
  "设 A": "Set A",
  "设 B": "Set B",
  "清除": "Clear",
  "字幕": "Subtitles",
  "加载字幕": "Load subtitle",
  "字幕延迟": "Delay",
  "字号": "Size",
  "无字幕": "No subtitle",
  "自动匹配": "Auto-matched",
  "字幕加载失败：{msg}": "Failed to load subtitle: {msg}",

  // 截图与串流
  "截图": "Snapshot",
  "已保存截图": "Snapshot saved",
  "截图失败：{msg}": "Snapshot failed: {msg}",
  "手机接着看": "Continue on phone",
  "复制链接": "Copy link",
  "二维码": "QR code",
  "手机连同一个 Wi-Fi，扫码接着看": "Same Wi-Fi — scan to keep watching",
  "已复制": "Copied",
  "复制失败": "Copy failed",
  "串流服务未启动": "Stream server not running",
  "在浏览器中打开": "Open in browser",

  // 进度记忆
  "从 {time} 继续": "Resumed at {time}",
  "已记住进度": "Position saved",
  "清除进度": "Clear position",

  // 状态与提示
  "当前格式无法在本机解码": "This format cannot be decoded here",
  "试试「手机接着看」，用手机浏览器打开": "Try “Continue on phone” and open it in a mobile browser",
  "窗口操作失败：{msg}": "Window action failed: {msg}",
  "关闭": "Close",
  "即将播放下一集：{name}": "Next up: {name}",
  "取消": "Cancel",
  "手机扫码打开": "Scan to open",
  "手机连同一个 Wi-Fi 后扫码即可": "Same Wi-Fi, then scan",
  "完成": "Done",
  "失败": "Failed",
  "预览模式：需要桌面外壳才能播放本地文件": "Preview mode: playing local files needs the desktop shell",
  "收到 {n} 个文件": "Received {n} files",
};

const EN: Dict = { ...COMMON_EN, ...PLAYER_EN };

export function useI18n() {
  const prefs = useSyncExternalStore(subscribe, getPrefs, getPrefs);
  const t = useCallback((zh: string, vars?: Vars) => translate(zh, vars, prefs.locale, EN), [prefs.locale]);
  const td = useCallback((text: string) => translateDynamic(text, prefs.locale, BACKEND_EN), [prefs.locale]);
  return { ...prefs, t, td, tag: localeTag(prefs.locale) };
}

/* ---------------- 偏好控件 ---------------- */

const NEXT_THEME: Record<ThemeMode, ThemeMode> = {
  dark: "light",
  light: "system",
  system: "dark",
};

function MoonIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
      <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z" />
    </svg>
  );
}

function SunIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </svg>
  );
}

function SystemIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
      <rect x="3" y="4" width="18" height="13" rx="1" />
      <path d="M8 21h8M12 17v4" />
    </svg>
  );
}

function SlidersIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
      <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
      <circle cx="15" cy="7" r="2" />
      <circle cx="9" cy="17" r="2" />
    </svg>
  );
}

export function PreferencePanel({ variant = "inline" }: { variant?: "inline" | "popover" }) {
  const { theme, locale, t } = useI18n();
  const themes: ThemeMode[] = ["dark", "light", "system"];
  return (
    <div className={variant === "popover" ? "pref-pop" : "pref-inline"}>
      <div className="pref-section">
        <span className="grow">{t("外观")}</span>
        <div className="pref-seg">
          {themes.map((m) => (
            <button key={m} className={theme === m ? "on" : ""} onClick={() => setTheme(m)}>
              {m === "dark" ? t("黑夜") : m === "light" ? t("白昼") : t("跟随系统")}
            </button>
          ))}
        </div>
      </div>
      <div className="pref-section">
        <span className="grow">{t("语言")}</span>
        <div className="pref-seg">
          <button className={locale === "zh" ? "on" : ""} onClick={() => setLocale("zh")}>中文</button>
          <button className={locale === "en" ? "on" : ""} onClick={() => setLocale("en")}>English</button>
        </div>
      </div>
    </div>
  );
}

export function PreferenceControls() {
  const { theme, locale, t } = useI18n();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const label = theme === "dark" ? t("外观：黑夜") : theme === "light" ? t("外观：白昼") : t("外观：跟随系统");

  return (
    <div className="pref-group" ref={ref}>
      <button className="pref-btn" title={label} aria-label={label} onClick={() => setTheme(NEXT_THEME[theme])}>
        {theme === "dark" ? <MoonIcon /> : theme === "light" ? <SunIcon /> : <SystemIcon />}
      </button>
      <button
        className="pref-btn mono"
        title={t("切换语言")}
        aria-label={t("切换语言")}
        onClick={() => setLocale(locale === "zh" ? "en" : "zh")}
      >
        {locale === "zh" ? "中" : "EN"}
      </button>
      <button className="pref-btn" title={t("外观")} aria-label={t("外观")} onClick={() => setOpen((v) => !v)}>
        <SlidersIcon />
      </button>
      {open && <PreferencePanel variant="popover" />}
    </div>
  );
}
