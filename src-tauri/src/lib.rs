/* Shadowmoon Player · Rust 后端
 *
 * 播放交给 WebView2 的媒体栈（H.264/AAC/VP8/VP9/Opus/FLAC/WAV…），
 * 这里负责：文件读取、目录播放列表、截图落盘、以及「把当前片源变成局域网串流」。
 * 串流是差异化能力：手机浏览器打开链接就能接着看（支持 Range，可拖进度）。
 */

use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Seek, SeekFrom, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    thread,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{Emitter, Manager, State, Window};

/* ================= 窗口控制 ================= */

#[tauri::command]
fn win_minimize(window: Window) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
fn win_toggle_maximize(window: Window) -> Result<bool, String> {
    let maximized = window.is_maximized().map_err(|e| e.to_string())?;
    if maximized {
        window.unmaximize().map_err(|e| e.to_string())?;
        Ok(false)
    } else {
        window.maximize().map_err(|e| e.to_string())?;
        Ok(true)
    }
}

#[tauri::command]
fn win_close(window: Window) -> Result<(), String> {
    window.close().map_err(|e| e.to_string())
}
/// 主动开始拖动。
///
/// 为什么不让前端靠 `data-tauri-drag-region`：Tauri v2 只认「点中的那个元素本身」，
/// 顶栏 brand 里盖着 <i> 和 <small>，点上去 target 是子元素，属性就不生效了。
#[tauri::command]
fn win_start_drag(window: Window) -> Result<(), String> {
    window.start_dragging().map_err(|e| e.to_string())
}


/* ================= 共享偏好 ================= */

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(default)]
struct Prefs {
    theme: String,
    locale: String,
}

impl Default for Prefs {
    fn default() -> Self {
        Self { theme: "dark".into(), locale: "zh".into() }
    }
}

fn prefs_path() -> PathBuf {
    let base = std::env::var("LOCALAPPDATA").unwrap_or_else(|_| ".".into());
    PathBuf::from(base).join("Shadowmoon").join("prefs.json")
}

#[tauri::command]
fn prefs_get() -> Option<Prefs> {
    let text = fs::read_to_string(prefs_path()).ok()?;
    serde_json::from_str::<Prefs>(text.trim_start_matches('\u{feff}')).ok()
}

#[tauri::command]
fn prefs_set(prefs: Prefs) -> Result<(), String> {
    let normalized = Prefs {
        theme: match prefs.theme.as_str() {
            "light" | "system" => prefs.theme.clone(),
            _ => "dark".into(),
        },
        locale: if prefs.locale == "en" { "en".into() } else { "zh".into() },
    };
    let path = prefs_path();
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(&normalized).map_err(|e| e.to_string())?;
    fs::write(path, text).map_err(|e| e.to_string())
}

/* ================= 文件与播放列表 ================= */

const MEDIA_EXT: &[&str] = &[
    "mp4", "m4v", "webm", "mkv", "mov", "ogv", "mp3", "m4a", "aac", "flac", "wav", "ogg", "opus",
];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MediaFile {
    name: String,
    path: String,
    size: u64,
    ext: String,
}

fn ext_lower(p: &Path) -> String {
    p.extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default()
}

/// 同目录下的媒体文件，按文件名排序（自然顺序交给前端）。
#[tauri::command]
fn list_dir(dir: String) -> Vec<MediaFile> {
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir(&dir) else { return out };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() || !MEDIA_EXT.contains(&ext_lower(&path).as_str()) {
            continue;
        }
        out.push(MediaFile {
            name: path
                .file_name()
                .map(|x| x.to_string_lossy().to_string())
                .unwrap_or_default(),
            path: path.to_string_lossy().to_string(),
            size: entry.metadata().map(|m| m.len()).unwrap_or(0),
            ext: ext_lower(&path),
        });
        if out.len() >= 500 {
            break;
        }
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    out
}

/// 读取文本（字幕等），限制 4 MB。
#[tauri::command]
fn read_text(path: String) -> Result<String, String> {
    let meta = fs::metadata(&path).map_err(|e| format!("无法读取：{e}"))?;
    if meta.len() > 4 * 1024 * 1024 {
        return Err("文件过大".into());
    }
    let bytes = fs::read(&path).map_err(|e| format!("无法读取：{e}"))?;
    let text = decode_text(&bytes);
    Ok(text)
}

/// 字幕常见是 GBK（老片子），先试 UTF-8，失败按 GBK。
fn decode_text(bytes: &[u8]) -> String {
    let trimmed = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    match std::str::from_utf8(trimmed) {
        Ok(s) => s.to_string(),
        Err(_) => {
            let (cow, _, _) = encoding_rs::GBK.decode(trimmed);
            cow.into_owned()
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SubtitleFile {
    name: String,
    path: String,
    /// 语言提示（zh / en / ja…），从 movie.zh.srt 这类后缀里取
    lang: String,
}

/// 找同目录下与视频同名的字幕：movie.mp4 → movie.srt / movie.zh.srt / movie.en.vtt。
fn collect_subtitles(video: &Path) -> Vec<SubtitleFile> {
    let Some(dir) = video.parent() else { return Vec::new() };
    let Some(stem) = video.file_stem().map(|s| s.to_string_lossy().to_string()) else {
        return Vec::new();
    };
    let stem_lc = stem.to_lowercase();
    let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };
    let mut out: Vec<SubtitleFile> = Vec::new();

    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let ext = ext_lower(&path);
        if ext != "srt" && ext != "vtt" {
            continue;
        }
        let Some(name) = path.file_name().map(|x| x.to_string_lossy().to_string()) else {
            continue;
        };
        // 去掉扩展名后的部分必须以视频名开头，避免把别的片子字幕挂上来
        let base = name
            .rsplit_once('.')
            .map(|(b, _)| b.to_string())
            .unwrap_or_else(|| name.clone());
        let base_lc = base.to_lowercase();
        if base_lc != stem_lc && !base_lc.starts_with(&format!("{stem_lc}.")) {
            continue;
        }
        let lang = if base_lc == stem_lc {
            "und".to_string()
        } else {
            base_lc[stem_lc.len() + 1..].to_string()
        };
        out.push(SubtitleFile { name, path: path.to_string_lossy().to_string(), lang });
    }

    // 完全同名的排最前，其次 zh，再按名字
    out.sort_by_key(|s| {
        let rank = if s.lang == "und" {
            0
        } else if s.lang.starts_with("zh") || s.lang.contains("chs") || s.lang.contains("chi") {
            1
        } else {
            2
        };
        (rank, s.name.to_lowercase())
    });
    out
}

#[tauri::command]
fn find_subtitles(path: String) -> Vec<SubtitleFile> {
    collect_subtitles(Path::new(&path))
}

/* ================= 截图 ================= */

fn b64_decode(input: &str) -> Vec<u8> {
    let mut table = [255u8; 256];
    let alphabet = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    for (i, c) in alphabet.iter().enumerate() {
        table[*c as usize] = i as u8;
    }
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf = 0u32;
    let mut bits = 0u32;
    for c in input.bytes() {
        if c == b'=' {
            break;
        }
        let v = table[c as usize];
        if v == 255 {
            continue;
        }
        buf = (buf << 6) | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
        }
    }
    out
}

fn pictures_dir() -> PathBuf {
    let home = std::env::var("USERPROFILE").unwrap_or_else(|_| ".".into());
    PathBuf::from(home).join("Pictures").join("Shadowmoon Player")
}

/// 保存播放器截图为 PNG（前端从 canvas 传 dataURL）。
#[tauri::command]
fn snapshot_save(data_url: String, name: String) -> Result<String, String> {
    let payload = data_url.split_once(',').map(|(_, b)| b).unwrap_or(&data_url);
    let bytes = b64_decode(payload);
    if bytes.is_empty() {
        return Err("截图数据为空".into());
    }
    let dir = pictures_dir();
    fs::create_dir_all(&dir).map_err(|e| format!("创建目录失败：{e}"))?;
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let stem = Path::new(&name)
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "snapshot".into());
    let file = dir.join(format!("{}-{}.png", sanitize(&stem), stamp));
    fs::write(&file, &bytes).map_err(|e| format!("写入失败：{e}"))?;
    Ok(file.to_string_lossy().to_string())
}

fn sanitize(s: &str) -> String {
    s.chars()
        .map(|c| if c.is_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect()
}

/* ================= 局域网串流（把当前片源递给手机） ================= */

#[derive(Default)]
struct StreamState {
    current: Mutex<Option<PathBuf>>,
    port: Mutex<u16>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StreamInfo {
    url: String,
    ip: String,
    port: u16,
    name: String,
}

fn lan_ip() -> String {
    std::net::UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))
        .and_then(|s| {
            s.connect("8.8.8.8:80")?;
            Ok(s.local_addr()?.ip().to_string())
        })
        .unwrap_or_else(|_| "127.0.0.1".into())
}

fn mime_of(p: &Path) -> &'static str {
    match ext_lower(p).as_str() {
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "mov" => "video/quicktime",
        "ogv" => "video/ogg",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "flac" => "audio/flac",
        "wav" => "audio/wav",
        "ogg" | "opus" => "audio/ogg",
        _ => "application/octet-stream",
    }
}

#[tauri::command]
fn stream_start(state: State<'_, Arc<StreamState>>, path: String) -> Result<StreamInfo, String> {
    let p = PathBuf::from(&path);
    if !p.is_file() {
        return Err("文件不存在".into());
    }
    let name = p
        .file_name()
        .map(|x| x.to_string_lossy().to_string())
        .unwrap_or_default();
    if let Ok(mut cur) = state.current.lock() {
        *cur = Some(p);
    }
    let port = state.port.lock().map(|g| *g).unwrap_or(0);
    if port == 0 {
        return Err("串流服务未启动".into());
    }
    let ip = lan_ip();
    Ok(StreamInfo {
        url: format!("http://{ip}:{port}/"),
        ip,
        port,
        name,
    })
}

fn respond(stream: &mut TcpStream, status: &str, ctype: &str, body: &[u8], extra: &str) {
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\n{extra}Cache-Control: no-store\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn parse_range(header: &str, len: u64) -> Option<(u64, u64)> {
    let spec = header.trim().strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (a, b) = first.split_once('-')?;
    if a.is_empty() {
        let n: u64 = b.trim().parse().ok()?;
        if n == 0 || len == 0 {
            return None;
        }
        return Some((len.saturating_sub(n), len - 1));
    }
    let start: u64 = a.trim().parse().ok()?;
    if start >= len {
        return None;
    }
    let end = if b.trim().is_empty() {
        len - 1
    } else {
        b.trim().parse::<u64>().ok()?.min(len - 1)
    };
    if end < start {
        return None;
    }
    Some((start, end))
}

fn serve_file(stream: &mut TcpStream, file: &Path, range: Option<&str>, head_only: bool) {
    let Ok(meta) = fs::metadata(file) else {
        respond(stream, "404 Not Found", "text/plain", b"404", "");
        return;
    };
    let len = meta.len();
    let ctype = mime_of(file);
    if let Some((start, end)) = range.and_then(|r| parse_range(r, len)) {
        let count = end - start + 1;
        let head = format!(
            "HTTP/1.1 206 Partial Content\r\nContent-Type: {ctype}\r\nContent-Length: {count}\r\nContent-Range: bytes {start}-{end}/{len}\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\n"
        );
        let _ = stream.write_all(head.as_bytes());
        if head_only {
            return;
        }
        if let Ok(mut f) = fs::File::open(file) {
            if f.seek(SeekFrom::Start(start)).is_ok() {
                let mut left = count;
                let mut buf = vec![0u8; 64 * 1024];
                while left > 0 {
                    let want = left.min(buf.len() as u64) as usize;
                    match f.read(&mut buf[..want]) {
                        Ok(0) => break,
                        Ok(n) => {
                            if stream.write_all(&buf[..n]).is_err() {
                                return;
                            }
                            left -= n as u64;
                        }
                        Err(_) => return,
                    }
                }
            }
        }
        return;
    }

    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {ctype}\r\nContent-Length: {len}\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\n"
    );
    let _ = stream.write_all(head.as_bytes());
    if head_only {
        return;
    }
    if let Ok(mut f) = fs::File::open(file) {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            match f.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if stream.write_all(&buf[..n]).is_err() {
                        return;
                    }
                }
                Err(_) => return,
            }
        }
    }
}

fn player_page(name: &str) -> String {
    format!(
        r#"<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>{name}</title>
<style>
:root{{color-scheme:dark}}
html,body{{margin:0;height:100%;background:#000;color:#e8e8e8;font:14px/1.5 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif}}
.wrap{{height:100%;display:flex;flex-direction:column}}
header{{padding:10px 14px;border-bottom:1px solid #1a1a1a;display:flex;gap:10px;align-items:baseline}}
h1{{margin:0;font-size:12px;letter-spacing:.16em;color:#c8a96a}}
span{{font-size:11px;color:#777;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}}
video{{flex:1;width:100%;min-height:0;background:#000}}
</style></head><body><div class=wrap>
<header><h1>SHADOWMOON</h1><span>{name}</span></header>
<video src="/v" controls autoplay playsinline poster=""></video>
</div></body></html>"#,
        name = html_escape(name)
    )
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

fn handle_http(state: Arc<StreamState>, mut stream: TcpStream) {
    let _ = stream.set_nodelay(true);
    let Ok(clone) = stream.try_clone() else { return };
    let mut reader = BufReader::new(clone);
    let mut line = String::new();
    if reader.read_line(&mut line).unwrap_or(0) == 0 {
        return;
    }
    let mut parts = line.split_whitespace();
    let method = parts.next().unwrap_or("GET").to_string();
    let target = parts.next().unwrap_or("/").to_string();
    let path = target.split('?').next().unwrap_or("/").to_string();

    let mut range: Option<String> = None;
    loop {
        let mut h = String::new();
        if reader.read_line(&mut h).unwrap_or(0) == 0 || h.trim().is_empty() {
            break;
        }
        if let Some((k, v)) = h.split_once(':') {
            if k.eq_ignore_ascii_case("range") {
                range = Some(v.trim().to_string());
            }
        }
    }

    let current = state.current.lock().ok().and_then(|g| g.clone());

    if path == "/v" {
        match current {
            Some(f) => serve_file(&mut stream, &f, range.as_deref(), method == "HEAD"),
            None => respond(&mut stream, "404 Not Found", "text/plain", b"no media", ""),
        }
        return;
    }

    if path == "/" {
        let name = current
            .as_ref()
            .and_then(|p| p.file_name().map(|x| x.to_string_lossy().to_string()))
            .unwrap_or_else(|| "Shadowmoon Player".into());
        let body = player_page(&name);
        respond(&mut stream, "200 OK", "text/html; charset=utf-8", body.as_bytes(), "");
        return;
    }

    respond(&mut stream, "404 Not Found", "text/plain", b"404", "");
}

fn start_stream_server(state: Arc<StreamState>) {
    thread::spawn(move || {
        let mut listener = None;
        for port in 47920..47932u16 {
            if let Ok(l) = TcpListener::bind((Ipv4Addr::UNSPECIFIED, port)) {
                if let Ok(mut g) = state.port.lock() {
                    *g = port;
                }
                listener = Some(l);
                break;
            }
        }
        let Some(listener) = listener else { return };
        for stream in listener.incoming() {
            if let Ok(s) = stream {
                let st = state.clone();
                thread::spawn(move || handle_http(st, s));
            }
        }
    });
}

/* ================= 系统集成 ================= */

#[tauri::command]
fn open_path(path: String) -> Result<(), String> {
    if Path::new(&path).exists() {
        std::process::Command::new("explorer").arg(&path).spawn().map_err(|e| e.to_string())?;
        Ok(())
    } else {
        Err("未找到".into())
    }
}

/* ================= 入口 ================= */

/* ---------------- 年度整活契约 ---------------- */
// 状态存在 %LOCALAPPDATA%\Shadowmoon\covenant.json，15 个应用共用一份。
// crate 零依赖，这里用一个 view 结构补上 serde 序列化。

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CovenantView {
    launches: u32,
    answered: bool,
    accepted: bool,
    never_ask: bool,
    should_ask: bool,
    first_seen: String,
}

impl From<shadowmoon_covenant::Covenant> for CovenantView {
    fn from(c: shadowmoon_covenant::Covenant) -> Self {
        Self {
            launches: c.launches,
            answered: c.answered,
            accepted: c.accepted,
            never_ask: c.never_ask,
            should_ask: c.should_ask(),
            first_seen: c.first_seen,
        }
    }
}

#[tauri::command]
fn covenant_launch() -> CovenantView {
    shadowmoon_covenant::bump_launch().into()
}

#[tauri::command]
fn covenant_answer(accepted: bool, never: bool) -> CovenantView {
    shadowmoon_covenant::answer(accepted, never).into()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .setup(|app| {
            let state = Arc::new(StreamState::default());
            start_stream_server(state.clone());
            app.manage(state);

            // 协作总线：订阅 drop.received，收到新落地的媒体目录就通知前端
            let handle = app.handle().clone();
            let bus = shadowmoon_bus::Client::new("player", "Player", &["media", "play"]);
            std::thread::spawn(move || {
                let _ = bus.hello();
                let _ = bus.publish("player.ready", serde_json::json!({ "v": 1 }));
                let mut since = 0u64;
                loop {
                    let (events, next) = bus.poll_with(since, 10_000);
                    since = next.max(since);
                    let mut got = false;
                    for ev in events {
                        if ev.topic == "drop.received" {
                            if let Some(dir) = ev.data.get("dir").and_then(|v| v.as_str()) {
                                let files = ev.data.get("files").and_then(|v| v.as_u64()).unwrap_or(0);
                                // 通知前端：新文件落地（前端决定是否加载目录）
                                let _ = handle.emit("bus:received", serde_json::json!({
                                    "dir": dir,
                                    "files": files,
                                    "peer": ev.data.get("peer").cloned().unwrap_or(serde_json::json!(null)),
                                }));
                                got = true;
                            }
                        }
                    }
                    // 心跳保活（仅在空闲周期，避免频繁 hello）
                    if !got && !bus.hello() {
                        break;
                    }
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            win_minimize,
            win_toggle_maximize,
            win_close,
            win_start_drag,
            prefs_get,
            prefs_set,
            list_dir,
            read_text,
            find_subtitles,
            snapshot_save,
            stream_start,
            open_path,
            covenant_launch,
            covenant_answer
        
        ])
        .run(tauri::generate_context!())
        .expect("error while running Shadowmoon Player");
}

/* ================= 单元测试 ================= */

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_range_headers() {
        assert_eq!(parse_range("bytes=0-99", 1000), Some((0, 99)));
        assert_eq!(parse_range("bytes=100-", 1000), Some((100, 999)));
        assert_eq!(parse_range("bytes=-100", 1000), Some((900, 999)));
        assert_eq!(parse_range("bytes=1000-", 1000), None);
        assert_eq!(parse_range("oops", 1000), None);
    }

    #[test]
    fn decodes_data_url_payload() {
        // "hello" 的 base64
        let bytes = b64_decode("aGVsbG8=");
        assert_eq!(bytes, b"hello".to_vec());
        let empty = b64_decode("");
        assert!(empty.is_empty());
    }

    #[test]
    fn sanitizes_snapshot_names() {
        assert_eq!(sanitize("电影 01.mkv"), "电影_01_mkv");
        assert_eq!(sanitize("a-b_c"), "a-b_c");
    }

    #[test]
    fn recognises_media_extensions() {
        assert!(MEDIA_EXT.contains(&"mp4"));
        assert!(MEDIA_EXT.contains(&"flac"));
        assert!(!MEDIA_EXT.contains(&"txt"));
    }

    #[test]
    fn collects_matching_subtitles() {
        // 系统临时目录在这台机器上有权限限制，改放 crate 内
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join(".test-tmp")
            .join(format!("sub-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        for name in ["movie.mp4", "movie.srt", "movie.zh.srt", "movie.en.vtt", "other.srt", "movie.ass"] {
            fs::write(dir.join(name), b"1").unwrap();
        }
        let list = collect_subtitles(&dir.join("movie.mp4"));
        let names: Vec<&str> = list.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, vec!["movie.srt", "movie.zh.srt", "movie.en.vtt"]);
        assert_eq!(list[0].lang, "und");
        assert_eq!(list[1].lang, "zh");
        // 名字相近但不同片子的字幕不能被带进来
        assert!(!names.contains(&"other.srt"));
        let _ = fs::remove_dir_all(&dir);
    }
}
