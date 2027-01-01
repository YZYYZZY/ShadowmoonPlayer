import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { PreferenceControls, useI18n } from "./lib/i18n";
import { fmtSize, isShell } from "./lib/format";
import {
  CloseIcon,
  DirIcon,
  FileIcon,
  MaxIcon,
  MinIcon,
  SendIcon,
} from "./components/icons";
import QrModal from "./components/QrModal";

interface MediaFile {
  name: string;
  path: string;
  size: number;
  ext: string;
}

interface SubtitleFile {
  name: string;
  path: string;
  lang: string;
}

interface StreamInfo {
  url: string;
  ip: string;
  port: number;
  name: string;
}

type Toast = { kind: "ok" | "bad"; text: string } | null;

const DEMO_FILES: MediaFile[] = [
  { name: "纪录片·山海.mp4", path: "D:////Media////纪录片·山海.mp4", size: 1_284_000_000, ext: "mp4" },
  { name: "演唱会 2024.mkv", path: "D:////Media////演唱会 2024.mkv", size: 3_200_000_000, ext: "mkv" },
  { name: "播客 第 12 期.mp3", path: "D:////Media////播客 第 12 期.mp3", size: 62_000_000, ext: "mp3" },
];

const POS_KEY = "shadowmoon.player.pos";
const SUB_EXT = ["srt", "vtt"];

/* ---------- 进度记忆 ---------- */

function loadPositions(): Record<string, number> {
  try {
    const raw = localStorage.getItem(POS_KEY);
    return raw ? (JSON.parse(raw) as Record<string, number>) : {};
  } catch {
    return {};
  }
}

function savePosition(path: string, t: number) {
  try {
    const map = loadPositions();
    if (t < 5) delete map[path];
    else map[path] = t;
    localStorage.setItem(POS_KEY, JSON.stringify(map));
  } catch {
    /* 忽略 */
  }
}

/* ---------- 字幕 ---------- */

function fmtTime(sec: number): string {
  if (!isFinite(sec) || sec < 0) return "00:00";
  const s = Math.floor(sec % 60);
  const m = Math.floor((sec / 60) % 60);
  const h = Math.floor(sec / 3600);
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function toVttTime(t: number): string {
  const v = Math.max(0, t);
  const ms = Math.round((v - Math.floor(v)) * 1000);
  const s = Math.floor(v) % 60;
  const m = Math.floor(v / 60) % 60;
  const h = Math.floor(v / 3600);
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(ms, 3)}`;
}

function parseTimestamp(ts: string): number {
  const m = ts.match(/(\d+):(\d+):(\d+)[,.](\d+)/);
  if (!m) return 0;
  return +m[1] * 3600 + +m[2] * 60 + +m[3] + +m[4] / 1000;
}

/** SRT / VTT → VTT，并把 offset（秒）烧进时间轴。 */
function toVtt(text: string, offset: number): string {
  const blocks = text.replace(/\r/g, "").split(/\n{2,}/);
  const out = ["WEBVTT", ""];
  for (const block of blocks) {
    const lines = block.split("\n").filter((l) => l.trim() !== "");
    const idx = lines.findIndex((l) => l.includes("-->"));
    if (idx === -1) continue;
    const [a, b] = lines[idx].split("-->").map((x) => x.trim());
    out.push(`${toVttTime(parseTimestamp(a) + offset)} --> ${toVttTime(parseTimestamp(b) + offset)}`);
    out.push(...lines.slice(idx + 1));
    out.push("");
  }
  return out.join("\n");
}

function dirOf(path: string): string {
  const i = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return i > 0 ? path.slice(0, i) : path;
}

export default function App() {
  const { t, td } = useI18n();
  const videoRef = useRef<HTMLVideoElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const audioRef = useRef<{ ctx: AudioContext; gain: GainNode } | null>(null);
  const lastSaved = useRef(0);

  const demo = !isShell();
  const [files, setFiles] = useState<MediaFile[]>(demo ? DEMO_FILES : []);
  const [index, setIndex] = useState(demo ? 0 : -1);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(1);
  const [gain, setGain] = useState(1);
  const [brightness, setBrightness] = useState(1);
  const [contrast, setContrast] = useState(1);
  const [saturate, setSaturate] = useState(1);
  const [ab, setAb] = useState<{ a: number | null; b: number | null }>({ a: null, b: null });
  const [subName, setSubName] = useState("");
  const [subPath, setSubPath] = useState("");
  const [subs, setSubs] = useState<SubtitleFile[]>([]);
  const [subUrl, setSubUrl] = useState("");
  const [subText, setSubText] = useState("");
  const [subOffset, setSubOffset] = useState(0);
  const [subSize, setSubSize] = useState(22);
  const [tab, setTab] = useState<"list" | "tune">("list");
  const [error, setError] = useState("");
  const [toast, setToast] = useState<Toast>(null);
  const [stream, setStream] = useState<StreamInfo | null>(null);
  const [showQr, setShowQr] = useState(false);
  const [dropOver, setDropOver] = useState(false);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [positions, setPositions] = useState<Record<string, number>>(() => loadPositions());
  const pendingPlay = useRef(false);

  const current = index >= 0 ? files[index] : null;

  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 2600);
    return () => window.clearTimeout(id);
  }, [toast]);

  const notify = useCallback((kind: "ok" | "bad", text: string) => setToast({ kind, text }), []);

  /* ---------- 打开文件 / 拖放 ---------- */

  const load = useCallback(
    async (path: string, keepList = false) => {
      if (!isShell()) {
        notify("bad", t("预览模式：需要桌面外壳才能播放本地文件"));
        return;
      }
      setError("");
      if (!keepList) {
        const list = await invoke<MediaFile[]>("list_dir", { dir: dirOf(path) }).catch(() => [] as MediaFile[]);
        const withFile = list.some((f) => f.path === path)
          ? list
          : [{ name: path.split(/[\\/]/).pop() ?? path, path, size: 0, ext: "" }, ...list];
        setFiles(withFile);
        setIndex(withFile.findIndex((f) => f.path === path));
      }
      setSubUrl("");
      setSubText("");
      setSubName("");
      setSubOffset(0);
      setAb({ a: null, b: null });
      setStream(null);
      try {
        localStorage.setItem("shadowmoon.player.last", path);
      } catch {
        /* 忽略 */
      }
    },
    [notify, t]
  );

  const openDialog = useCallback(async () => {
    if (!isShell()) {
      notify("bad", t("预览模式：需要桌面外壳才能播放本地文件"));
      return;
    }
    try {
      const picked = await openFileDialog({
        multiple: false,
        title: t("打开文件"),
        filters: [{ name: "Media", extensions: ["mp4", "mkv", "webm", "mov", "m4v", "mp3", "flac", "wav", "ogg", "m4a"] }],
      });
      if (typeof picked === "string") void load(picked);
    } catch {
      /* 取消 */
    }
  }, [load, notify, t]);

  // 协作总线：Drop 收到文件后，后端广播 bus:received，这里提示并加载目录
  useEffect(() => {
    if (!isShell()) return;
    let unlisten: (() => void) | undefined;
    void (async () => {
      try {
        unlisten = await listen<{ dir: string; files: number; peer: string | null }>(
          "bus:received",
          (event) => {
            const { dir, files } = event.payload;
            notify("ok", t("收到 {n} 个文件", { n: files }));
            // 加载目录里的媒体文件（取第一个可播的）
            void invoke<MediaFile[]>("list_dir", { dir })
              .then((list) => {
                if (list.length > 0) void load(list[0].path);
              })
              .catch(() => undefined);
          }
        );
      } catch {
        /* 预览/无事件支持时忽略 */
      }
    })();
    return () => {
      if (unlisten) unlisten();
    };
  }, [load, notify, t]);

  useEffect(() => {
    if (!isShell()) return;
    let off: (() => void) | undefined;
    getCurrentWebview()
      .onDragDropEvent((event) => {
        const p = event.payload;
        if (p.type === "over") setDropOver(true);
        else if (p.type === "leave") setDropOver(false);
        else if (p.type === "drop") {
          setDropOver(false);
          const media = p.paths.find((x) => !SUB_EXT.some((e) => x.toLowerCase().endsWith(`.${e}`)));
          const sub = p.paths.find((x) => SUB_EXT.some((e) => x.toLowerCase().endsWith(`.${e}`)));
          if (sub) void loadSubtitle(sub);
          if (media) void load(media);
        }
      })
      .then((fn) => {
        off = fn;
      })
      .catch(() => undefined);
    return () => off?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ---------- 播放控制 ---------- */

  const stepIndex = useCallback(
    (delta: number) => {
      if (files.length === 0) return;
      const next = (index + delta + files.length) % files.length;
      setIndex(next);
    },
    [files.length, index]
  );

  useEffect(() => {
    if (!isShell()) return;
    try {
      const prefs = JSON.parse(localStorage.getItem("shadowmoon.player.prefs") || "{}");
      if (typeof prefs.rate === "number") setRate(prefs.rate);
      if (typeof prefs.volume === "number") setVolume(prefs.volume);
    } catch {
      /* 忽略 */
    }
    const last = localStorage.getItem("shadowmoon.player.last");
    if (last) void load(last);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem("shadowmoon.player.prefs", JSON.stringify({ rate, volume }));
    } catch {
      /* 忽略 */
    }
  }, [rate, volume]);

  const onEnded = useCallback(() => {
    if (files.length > 1) setCountdown(3);
  }, [files.length]);

  useEffect(() => {
    if (countdown == null) return;
    if (countdown <= 0) {
      pendingPlay.current = true;
      stepIndex(1);
      setCountdown(null);
      return;
    }
    const id = window.setTimeout(() => setCountdown((c) => (c == null ? null : c - 1)), 1000);
    return () => window.clearTimeout(id);
  }, [countdown, stepIndex]);

  const toggle = useCallback(() => {
    const v = videoRef.current;
    if (!v || !current) return;
    if (v.paused) void v.play().catch(() => setError(t("当前格式无法在本机解码")));
    else v.pause();
  }, [current, t]);

  const seek = useCallback((t2: number) => {
    const v = videoRef.current;
    if (!v) return;
    v.currentTime = Math.max(0, Math.min(v.duration || 0, t2));
  }, []);

  /* ---------- 音量增益（WebAudio） ---------- */

  const applyGain = useCallback((value: number) => {
    setGain(value);
    const v = videoRef.current;
    if (!v) return;
    if (!audioRef.current) {
      if (value === 1) return;
      try {
        const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        const ctx = new Ctx();
        const src = ctx.createMediaElementSource(v);
        const g = ctx.createGain();
        src.connect(g);
        g.connect(ctx.destination);
        audioRef.current = { ctx, gain: g };
      } catch {
        return;
      }
    }
    audioRef.current.gain.gain.value = value;
  }, []);

  /* ---------- 截图 ---------- */

  const snapshot = useCallback(async () => {
    const v = videoRef.current;
    if (!v || !current) return;
    try {
      const canvas = document.createElement("canvas");
      canvas.width = v.videoWidth || 1280;
      canvas.height = v.videoHeight || 720;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL("image/png");
      const path = await invoke<string>("snapshot_save", { dataUrl, name: current.name });
      notify("ok", `${t("已保存截图")} · ${path.split(/[\\/]/).pop()}`);
    } catch (e) {
      notify("bad", t("截图失败：{msg}", { msg: td(String(e)) }));
    }
  }, [current, notify, t, td]);

  /* ---------- 字幕 ---------- */

  const loadSubtitle = useCallback(
    async (path: string) => {
      if (!isShell()) return;
      try {
        const text = await invoke<string>("read_text", { path });
        const vtt = toVtt(text, 0);
        if (subUrl) URL.revokeObjectURL(subUrl);
        setSubText(text);
        setSubOffset(0);
        setSubName(path.split(/[\\/]/).pop() ?? "");
        setSubPath(path);
        
        setSubUrl(URL.createObjectURL(new Blob([vtt], { type: "text/vtt" })));
      } catch (e) {
        notify("bad", t("字幕加载失败：{msg}", { msg: td(String(e)) }));
      }
    },
    [notify, subUrl, t, td]
  );

  const pickSubtitle = useCallback(async () => {
    if (!isShell()) return;
    try {
      const picked = await openFileDialog({
        multiple: false,
        title: t("加载字幕"),
        filters: [{ name: "Subtitle", extensions: ["srt", "vtt"] }],
      });
      if (typeof picked === "string") void loadSubtitle(picked);
    } catch {
      /* 取消 */
    }
  }, [loadSubtitle, t]);

  const loadSubRef = useRef(loadSubtitle);
  loadSubRef.current = loadSubtitle;

  /* 换片时自动找同目录、同名前缀的字幕并挂上 */
  useEffect(() => {
    if (!isShell() || !current) {
      setSubs([]);
      return;
    }
    let alive = true;
    invoke<SubtitleFile[]>("find_subtitles", { path: current.path })
      .then((list) => {
        if (!alive) return;
        setSubs(list);
        if (list.length > 0) void loadSubRef.current(list[0].path);
        else setSubPath("");
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.path]);

  useEffect(() => {
    if (!subText) return;
    const vtt = toVtt(subText, subOffset);
    const url = URL.createObjectURL(new Blob([vtt], { type: "text/vtt" }));
    setSubUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return url;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subOffset]);

  /* ---------- 串流 ---------- */

  const startStream = useCallback(async () => {
    if (!current || !isShell()) return;
    try {
      const info = await invoke<StreamInfo>("stream_start", { path: current.path });
      setStream(info);
      setShowQr(true);
    } catch (e) {
      notify("bad", td(String(e)));
    }
  }, [current, notify, td]);

  const toggleFullscreen = useCallback(async () => {
    const node = stageRef.current;
    if (!node) return;
    if (document.fullscreenElement) await document.exitFullscreen().catch(() => undefined);
    else await node.requestFullscreen().catch(() => undefined);
  }, []);

  /* ---------- 键盘快捷键 ---------- */

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA")) return;
      const v = videoRef.current;
      if (!v) return;
      switch (e.key) {
        case " ":
        case "k":
          e.preventDefault();
          toggle();
          break;
        case "ArrowRight":
          e.preventDefault();
          seek(v.currentTime + (e.shiftKey ? 30 : 5));
          break;
        case "ArrowLeft":
          e.preventDefault();
          seek(v.currentTime - (e.shiftKey ? 30 : 5));
          break;
        case "ArrowUp":
          e.preventDefault();
          setVolume((x) => Math.min(1, +(x + 0.05).toFixed(2)));
          break;
        case "ArrowDown":
          e.preventDefault();
          setVolume((x) => Math.max(0, +(x - 0.05).toFixed(2)));
          break;
        case "m":
          setMuted((m) => !m);
          break;
        case "f":
          void toggleFullscreen();
          break;
        case "s":
          void snapshot();
          break;
        case "]":
          setRate((r) => Math.min(3, +(r + 0.25).toFixed(2)));
          break;
        case "[":
          setRate((r) => Math.max(0.25, +(r - 0.25).toFixed(2)));
          break;
        case ",":
          v.pause();
          v.currentTime = Math.max(0, v.currentTime - 1 / 30);
          break;
        case ".":
          v.pause();
          v.currentTime = Math.min(v.duration || 0, v.currentTime + 1 / 30);
          break;
        default:
          break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [seek, snapshot, toggle]);

  /* ---------- 视频副作用 ---------- */

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    v.volume = volume;
    v.muted = muted;
    v.playbackRate = rate;
  }, [volume, muted, rate, index]);

  useEffect(() => {
    const v = videoRef.current;
    if (!v || !current) return;
    v.src = isShell() ? convertFileSrc(current.path) : "";
    v.load();
    setTime(0);
    setDuration(0);
    setBuffered(0);
    setPlaying(false);
  }, [current]);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const onLoaded = () => {
      setDuration(v.duration || 0);
      const saved = loadPositions()[current?.path ?? ""];
      if (saved && saved > 5 && saved < (v.duration || 0) - 10) {
        v.currentTime = saved;
        notify("ok", t("从 {time} 继续", { time: fmtTime(saved) }));
      }
      if (pendingPlay.current) {
        pendingPlay.current = false;
        void v.play().catch(() => undefined);
      } else if (playing) {
        void v.play().catch(() => undefined);
      }
    };
    const onTime = () => {
      setTime(v.currentTime);
      const b = v.buffered;
      if (b.length > 0) setBuffered(b.end(b.length - 1));
      if (ab.a != null && ab.b != null && v.currentTime >= ab.b) v.currentTime = ab.a;
      if (Math.abs(v.currentTime - lastSaved.current) >= 5) {
        lastSaved.current = v.currentTime;
        savePosition(current?.path ?? "", v.currentTime);
        setPositions(loadPositions());
      }
    };
    v.addEventListener("loadedmetadata", onLoaded);
    v.addEventListener("timeupdate", onTime);
    v.addEventListener("play", () => setPlaying(true));
    v.addEventListener("pause", () => setPlaying(false));
    return () => {
      v.removeEventListener("loadedmetadata", onLoaded);
      v.removeEventListener("timeupdate", onTime);
    };
  }, [ab, current, notify, playing, t]);

  useEffect(() => {
    const onBeforeUnload = () => {
      const v = videoRef.current;
      if (v && current) savePosition(current.path, v.currentTime);
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [current]);

  const pct = useCallback((v: number) => (duration > 0 ? `${Math.min(100, (v / duration) * 100)}%` : "0%"), [duration]);

  const winAction = useCallback(
    async (action: "minimize" | "maximize" | "close") => {
      if (!isShell()) return;
      try {
        if (action === "minimize") await invoke("win_minimize");
        else if (action === "close") await invoke("win_close");
        else await invoke("win_toggle_maximize");
      } catch (e) {
        notify("bad", t("窗口操作失败：{msg}", { msg: td(String(e)) }));
      }
    },
    [notify, t, td]
  );

  const copy = useCallback(
    async (text: string) => {
      try {
        await navigator.clipboard.writeText(text);
        notify("ok", t("已复制"));
      } catch {
        notify("bad", t("复制失败"));
      }
    },
    [notify, t]
  );

  const playable = useMemo(() => files.filter((f) => f.path), [files]);

  return (
    <div className={`app${demo ? " demo" : ""}`}>
      <header className="topbar"
        onMouseDown={(e) => {
          if (e.button !== 0) return;
          const el = e.target as HTMLElement;
          if (el.closest("button, input, a, select, .pref-group")) return;
          void import("@tauri-apps/api/core")
            .then(({ invoke }) => invoke("win_start_drag"))
            .catch(() => {});
        }}
        >
        <div className="brand"><i />SHADOWMOON <small>PLAYER</small></div>
        <div className="now" title={current?.path}>{current?.name ?? t("把视频或音频拖进窗口")}</div>
        <div className="spacer" data-tauri-drag-region />
        {current && (
          <>
            <button className="icon-btn" title={t("截图")} onClick={() => void snapshot()}>{t("截图")}</button>
            <button className="icon-btn" title={t("手机接着看")} onClick={() => void startStream()}>
              <SendIcon /> {t("手机接着看")}
            </button>
          </>
        )}
        <PreferenceControls />
        <div className="win-controls">
          <button className="wc" aria-label={t("最小化")} onClick={() => void winAction("minimize")}><MinIcon /></button>
          <button className="wc" aria-label={t("最大化")} onClick={() => void winAction("maximize")}><MaxIcon /></button>
          <button className="wc close" aria-label={t("关闭")} onClick={() => void winAction("close")}><CloseIcon /></button>
        </div>
      </header>

      <div className="main">
        <div className={`stage${dropOver ? " over" : ""}`} ref={stageRef} onDoubleClick={() => void toggleFullscreen()}>
          {current ? (
            <video
              ref={videoRef}
              className="video"
              style={{ filter: `brightness(${brightness}) contrast(${contrast}) saturate(${saturate})` }}
              onClick={toggle}
              onError={() => { if (!demo) setError(t("当前格式无法在本机解码")); }}
              onEnded={onEnded}
              playsInline
            >
              {subUrl && <track key={subUrl} kind="subtitles" src={subUrl} default />}
            </video>
          ) : (
            <div className="stage-empty" onClick={() => void openDialog()}>
              <div className="big-icon"><FileIcon /></div>
              <div className="dz-title">{t("把视频或音频拖进窗口")}</div>
              <div className="dz-sub">{t("支持 MP4 / WebM / MKV / MP3 / FLAC，具体取决于系统解码器")}</div>
              <button className="btn primary sm">{t("打开文件")}</button>
            </div>
          )}

          {countdown != null && (
            <div className="next-hint">
              <span className="mono">
                {t("即将播放下一集：{name}", { name: files[(index + 1) % files.length]?.name ?? "" })}
              </span>
              <b className="mono">{countdown}</b>
              <button className="btn sm" onClick={() => setCountdown(null)}>{t("取消")}</button>
            </div>
          )}

          {error && (
            <div className="err-box">
              <b>{error}</b>
              <span>{t("试试「手机接着看」，用手机浏览器打开")}</span>
              <button className="btn primary sm" onClick={() => void startStream()}>{t("手机接着看")}</button>
            </div>
          )}

          {current && (
            <div className="overlay">
              <div
                className="seek"
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  seek(((e.clientX - rect.left) / rect.width) * duration);
                }}
              >
                <div className="buf" style={{ width: pct(buffered) }} />
                <div className="played" style={{ width: pct(time) }} />
                {ab.a != null && <i className="ab a" style={{ left: pct(ab.a) }} />}
                {ab.b != null && <i className="ab b" style={{ left: pct(ab.b) }} />}
              </div>

              <div className="ctl-row">
                <button className="ctl" onClick={toggle} title={playing ? t("暂停") : t("播放")}>
                  {playing ? "❚❚" : "▶"}
                </button>
                <button className="ctl" onClick={() => stepIndex(-1)} title={t("上一个")}>⏮</button>
                <button className="ctl" onClick={() => stepIndex(1)} title={t("下一个")}>⏭</button>
                <span className="time mono">{fmtTime(time)} / {fmtTime(duration)}</span>

                <div className="spacer" />

                <button className="ctl text" onClick={() => setAb((s) => ({ ...s, a: time }))} title={t("设 A")}>
                  A
                </button>
                <button className="ctl text" onClick={() => setAb((s) => ({ ...s, b: time }))} title={t("设 B")}>
                  B
                </button>
                <button className="ctl text" onClick={() => setAb({ a: null, b: null })} title={t("清除")}>✕</button>
                <button className="ctl text" onClick={() => void pickSubtitle()} title={t("加载字幕")}>CC</button>

                <select
                  className="rate mono"
                  value={rate}
                  onChange={(e) => setRate(Number(e.target.value))}
                  title={t("倍速")}
                >
                  {[0.5, 0.75, 1, 1.25, 1.5, 2, 3].map((r) => (
                    <option key={r} value={r}>{r}×</option>
                  ))}
                </select>

                <input
                  className="vol"
                  type="range"
                  min={0}
                  max={1}
                  step={0.02}
                  value={muted ? 0 : volume}
                  onChange={(e) => {
                    setVolume(Number(e.target.value));
                    setMuted(false);
                  }}
                  title={t("音量")}
                />
                <button className="ctl" onClick={() => setMuted((m) => !m)} title={muted ? t("取消静音") : t("静音")}>
                  {muted || volume === 0 ? "🔇" : "🔊"}
                </button>
                <button className="ctl" onClick={() => void toggleFullscreen()} title={t("全屏")}>⛶</button>
              </div>
            </div>
          )}
        </div>

        <aside className="side">
          <div className="side-head">
            <div className="seg xs">
              <button className={tab === "list" ? "on" : ""} onClick={() => setTab("list")}>{t("播放列表")}</button>
              <button className={tab === "tune" ? "on" : ""} onClick={() => setTab("tune")}>{t("调节")}</button>
            </div>
            <div className="spacer" />
            {tab === "list" && files.length > 0 && (
              <span className="n mono">{t("同目录 {n} 个文件", { n: files.length })}</span>
            )}
          </div>

          {tab === "list" ? (
            <div className="list">
              {files.length === 0 && <div className="empty">{t("暂无播放列表")}</div>}
              {playable.map((f, i) => (
                <div
                  key={f.path}
                  className={`row${i === index ? " on" : ""}`}
                  onClick={() => setIndex(i)}
                  title={f.path}
                >
                  <span className="row-ico"><DirIcon /></span>
                  <div className="row-body">
                    <div className="row-name">{f.name}</div>
                    <div className="row-meta mono">
                      {f.size > 0 ? fmtSize(f.size) : f.ext}
                      {positions[f.path] ? ` · ${fmtTime(positions[f.path])}` : ""}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="tune">
              <div className="field">
                <span className="label">{t("亮度")} <b className="mono">{brightness.toFixed(2)}</b></span>
                <input type="range" min={0.4} max={1.6} step={0.02} value={brightness} onChange={(e) => setBrightness(Number(e.target.value))} />
              </div>
              <div className="field">
                <span className="label">{t("对比度")} <b className="mono">{contrast.toFixed(2)}</b></span>
                <input type="range" min={0.4} max={1.8} step={0.02} value={contrast} onChange={(e) => setContrast(Number(e.target.value))} />
              </div>
              <div className="field">
                <span className="label">{t("饱和度")} <b className="mono">{saturate.toFixed(2)}</b></span>
                <input type="range" min={0} max={2} step={0.02} value={saturate} onChange={(e) => setSaturate(Number(e.target.value))} />
              </div>
              <div className="field">
                <span className="label">{t("增益")} <b className="mono">{gain.toFixed(1)}×</b></span>
                <input type="range" min={1} max={3} step={0.1} value={gain} onChange={(e) => applyGain(Number(e.target.value))} />
              </div>
              <button
                className="btn sm wide"
                onClick={() => {
                  setBrightness(1);
                  setContrast(1);
                  setSaturate(1);
                  applyGain(1);
                }}
              >
                {t("重置")}
              </button>

              <div className="field">
                <span className="label">{t("字幕")}</span>
                {subs.length > 1 ? (
                  <select
                    className="sub-select"
                    value={subPath}
                    onChange={(e) => void loadSubtitle(e.target.value)}
                    title={t("自动匹配")}
                  >
                    {subs.map((x) => (
                      <option key={x.path} value={x.path}>
                        {x.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <div className="sub-line mono">{subName || t("无字幕")}</div>
                )}
                {subs.length > 0 && (
                  <div className="sub-line mono dim">
                    {t("自动匹配")} · {subs.length}
                  </div>
                )}
                <div className="sub-actions">
                  <button className="btn sm" onClick={() => void pickSubtitle()}>{t("加载字幕")}</button>
                  {subUrl && (
                    <button className="btn sm" onClick={() => { setSubUrl(""); setSubText(""); setSubName(""); }}>
                      {t("清除")}
                    </button>
                  )}
                </div>
              </div>
              {subUrl && (
                <>
                  <div className="field">
                    <span className="label">{t("字幕延迟")} <b className="mono">{subOffset.toFixed(1)}s</b></span>
                    <input type="range" min={-10} max={10} step={0.1} value={subOffset} onChange={(e) => setSubOffset(Number(e.target.value))} />
                  </div>
                  <div className="field">
                    <span className="label">{t("字号")} <b className="mono">{subSize}</b></span>
                    <input type="range" min={14} max={44} step={1} value={subSize} onChange={(e) => setSubSize(Number(e.target.value))} />
                  </div>
                </>
              )}
            </div>
          )}
        </aside>
      </div>

      <footer className="statusbar">
        <span className="mono">
          {current ? `${current.ext.toUpperCase()} · ${fmtTime(time)} / ${fmtTime(duration)}` : "—"}
        </span>
        <div className="spacer" />
        <button className="toggle" onClick={() => void openDialog()}>{t("打开文件")}</button>
      </footer>

      <style>{`video::cue{font-size:${subSize}px;background:rgba(0,0,0,.55);color:#fff;font-family:var(--sm-font-sans)}`}</style>

      {showQr && stream && (
        <QrModal
          value={stream.url}
          onClose={() => setShowQr(false)}
          extra={
            <div className="qr-extra">
              <button className="btn sm" onClick={() => void copy(stream.url)}>{t("复制链接")}</button>
              <button className="btn sm" onClick={() => void invoke("open_path", { path: "http://" }).catch(() => undefined)}>
                {t("在浏览器中打开")}
              </button>
            </div>
          }
        />
      )}

      {toast && (
        <div className="toast-wrap">
          <div className={`toast${toast.kind === "bad" ? " bad" : ""}`}>
            <b>{toast.kind === "bad" ? t("失败") : t("完成")}</b>
            {toast.text}
          </div>
        </div>
      )}
    </div>
  );

}
