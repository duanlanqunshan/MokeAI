//! 外部 Agent「操作员模式」的本地控制服务。
//!
//! 流程：
//! 1. 前端在「设置 → 小说 → 外部 Agent（操作员模式）」打开总开关后，
//!    调用 `moke_control_apply(enabled=true, projectPath)` 启动本服务；
//! 2. 服务只绑 `127.0.0.1` 的随机端口，生成一次性 Bearer 令牌，并把
//!    `{ pid, app, port, token, projectPath, startedAt }` 写到
//!    `%LOCALAPPDATA%\Moke\control.json`（应用退出即删除）；
//! 3. 外部 MCP 桥读取该文件，携带令牌访问 `/v1/*`；
//! 4. 本服务校验路径 + 令牌后，经 Tauri event（`moke-control-request`）
//!    把请求转给前端分发（`control-api.ts`），并用 channel 等待前端
//!    `moke_control_respond(id, response)` 回传，再写回 HTTP 响应。
//!
//! 这里不实现业务语义（章节/任务/审计都在前端），只做传输与鉴权。

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::thread;
use std::time::Duration;
use tauri::Emitter;
use tiny_http::{Header, Request, Response, Server};
use uuid::Uuid;

pub const REQUEST_EVENT: &str = "moke-control-request";
const APP_NAME: &str = "Moke";
const DISCOVERY_FILE: &str = "control.json";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(45);

static ENABLED: AtomicBool = AtomicBool::new(false);
static RUNNING: AtomicBool = AtomicBool::new(false);

fn port_slot() -> &'static Mutex<Option<u16>> {
    static PORT: OnceLock<Mutex<Option<u16>>> = OnceLock::new();
    PORT.get_or_init(|| Mutex::new(None))
}

fn token_slot() -> &'static Mutex<String> {
    static TOKEN: Mutex<String> = Mutex::new(String::new());
    &TOKEN
}

fn started_at_slot() -> &'static Mutex<String> {
    static STARTED_AT: Mutex<String> = Mutex::new(String::new());
    &STARTED_AT
}

fn project_path_slot() -> &'static Mutex<String> {
    static PROJECT_PATH: Mutex<String> = Mutex::new(String::new());
    &PROJECT_PATH
}

fn stop_flag_slot() -> &'static Mutex<Option<Arc<AtomicBool>>> {
    static STOP: Mutex<Option<Arc<AtomicBool>>> = Mutex::new(None);
    &STOP
}

fn app_slot() -> &'static Mutex<Option<tauri::AppHandle>> {
    static APP: Mutex<Option<tauri::AppHandle>> = Mutex::new(None);
    &APP
}

fn pending_map() -> &'static Mutex<HashMap<String, mpsc::Sender<serde_json::Value>>> {
    static PENDING: OnceLock<Mutex<HashMap<String, mpsc::Sender<serde_json::Value>>>> = OnceLock::new();
    PENDING.get_or_init(|| Mutex::new(HashMap::new()))
}

fn start_lock() -> &'static Mutex<()> {
    static LOCK: Mutex<()> = Mutex::new(());
    &LOCK
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentControlStatus {
    pub enabled: bool,
    pub running: bool,
    pub port: Option<u16>,
    pub discovery_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveryInfo {
    pub pid: u32,
    pub app: String,
    pub port: u16,
    pub token: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_path: Option<String>,
    pub started_at: String,
}

// ── discovery 文件 ─────────────────────────────────────────────────────────

fn discovery_dir_from_env(
    local_app_data: Option<String>,
    xdg_config_home: Option<String>,
    home: Option<String>,
) -> Option<PathBuf> {
    if let Some(dir) = local_app_data.filter(|v| !v.trim().is_empty()) {
        return Some(PathBuf::from(dir).join(APP_NAME));
    }
    if let Some(dir) = xdg_config_home.filter(|v| !v.trim().is_empty()) {
        return Some(PathBuf::from(dir).join(APP_NAME));
    }
    if let Some(home) = home.filter(|v| !v.trim().is_empty()) {
        #[cfg(target_os = "macos")]
        {
            return Some(PathBuf::from(home).join("Library").join("Application Support").join(APP_NAME));
        }
        #[cfg(not(target_os = "macos"))]
        {
            return Some(PathBuf::from(home).join(".config").join(APP_NAME));
        }
    }
    None
}

pub fn discovery_file_path() -> PathBuf {
    #[cfg(target_os = "windows")]
    let base = discovery_dir_from_env(std::env::var("LOCALAPPDATA").ok(), None, None);
    #[cfg(target_os = "macos")]
    let base = discovery_dir_from_env(None, None, std::env::var("HOME").ok());
    #[cfg(all(unix, not(target_os = "macos")))]
    let base = discovery_dir_from_env(
        None,
        std::env::var("XDG_CONFIG_HOME").ok(),
        std::env::var("HOME").ok(),
    );
    #[cfg(not(any(target_os = "windows", target_os = "macos", unix)))]
    let base: Option<PathBuf> = None;

    base.unwrap_or_else(|| PathBuf::from("."))
        .join(DISCOVERY_FILE)
}

fn write_discovery_at(path: &Path, info: &DiscoveryInfo) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let text = serde_json::to_string(info).unwrap_or_default();
    std::fs::write(path, text)
}

#[cfg(test)]
fn read_discovery_at(path: &Path) -> Option<DiscoveryInfo> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str::<DiscoveryInfo>(&text).ok()
}

fn remove_discovery_at(path: &Path) {
    let _ = std::fs::remove_file(path);
}

fn refresh_discovery_file() {
    let port = match *port_slot().lock().unwrap() {
        Some(p) => p,
        None => return,
    };
    let token = token_slot().lock().unwrap().clone();
    if token.is_empty() {
        return;
    }
    let project_raw = project_path_slot().lock().unwrap().clone();
    let info = DiscoveryInfo {
        pid: std::process::id(),
        app: APP_NAME.to_string(),
        port,
        token,
        project_path: if project_raw.is_empty() {
            None
        } else {
            Some(project_raw)
        },
        started_at: started_at_slot().lock().unwrap().clone(),
    };
    if let Err(err) = write_discovery_at(&discovery_file_path(), &info) {
        eprintln!("[agent-control] 写入 control.json 失败：{err}");
    }
}

// ── 请求路径 / 令牌校验（纯函数，便于测试） ───────────────────────────────

/// 只接受 `/v1/*`，去掉查询串，拒绝 `..` 以及反斜杠/空字节。
fn normalize_request_path(url: &str) -> Result<String, (u16, &'static str)> {
    let raw = url.split('?').next().unwrap_or("");
    if raw.contains("..") || raw.contains('\\') || raw.contains('\0') {
        return Err((400, "非法请求路径"));
    }
    if !raw.starts_with("/v1/") {
        return Err((404, "未知接口（只开放 /v1/*）"));
    }
    let trimmed = if raw.len() > 1 { raw.trim_end_matches('/') } else { raw };
    let path = if trimmed.is_empty() { "/" } else { trimmed };
    if !path.starts_with("/v1/") {
        return Err((404, "未知接口（只开放 /v1/*）"));
    }
    Ok(path.to_string())
}

fn parse_bearer(value: &str) -> Option<String> {
    let trimmed = value.trim();
    let (scheme, rest) = trimmed.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = rest.trim();
    if token.is_empty() {
        return None;
    }
    Some(token.to_string())
}

fn authorization_token(headers: &[Header]) -> Option<String> {
    headers
        .iter()
        .find(|h| h.field.equiv("Authorization"))
        .and_then(|h| parse_bearer(h.value.as_str()))
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn is_authorized(headers: &[Header], expected: &str) -> bool {
    if expected.is_empty() {
        return false;
    }
    match authorization_token(headers) {
        Some(token) => constant_time_eq(token.as_bytes(), expected.as_bytes()),
        None => false,
    }
}

fn build_event_payload(
    id: &str,
    method: &str,
    path: &str,
    body: serde_json::Value,
) -> serde_json::Value {
    serde_json::json!({
        "id": id,
        "method": method,
        "path": path,
        "body": body,
    })
}

/// 把前端回传的 `{ status, body }` 规范化成 HTTP 状态码 + JSON 文本。
fn encode_response(response: &serde_json::Value) -> (u16, String) {
    let status = response
        .get("status")
        .and_then(|v| v.as_u64())
        .map(|v| v.clamp(100, 599) as u16)
        .unwrap_or(200);
    let body_text = match response.get("body") {
        Some(value) if !value.is_null() => value.to_string(),
        _ => r#"{"ok":false,"error":"空响应"}"#.to_string(),
    };
    (status, body_text)
}

fn json_header() -> Header {
    Header::from_bytes("Content-Type", "application/json; charset=utf-8")
        .expect("static content-type header is valid")
}

fn respond_raw(request: Request, status: u16, body: String) {
    let response = Response::from_string(body)
        .with_status_code(status)
        .with_header(json_header());
    let _ = request.respond(response);
}

fn respond_json(request: Request, status: u16, body: serde_json::Value) {
    respond_raw(request, status, body.to_string());
}

// ── 前端回传通道 ───────────────────────────────────────────────────────────

/// 前端调用 `moke_control_respond(id, response)`：把响应交给等待中的 HTTP 线程。
/// 找不到对应 id（已超时/重复回传）返回 false。
pub fn respond(id: &str, response: serde_json::Value) -> bool {
    let sender = pending_map().lock().unwrap().remove(id);
    match sender {
        Some(tx) => tx.send(response).is_ok(),
        None => false,
    }
}

// ── 生命周期 ───────────────────────────────────────────────────────────────

/// 应用启动时登记 AppHandle，并清理上一次可能残留的 control.json。
pub fn init(app: tauri::AppHandle) {
    *app_slot().lock().unwrap() = Some(app);
    remove_discovery_at(&discovery_file_path());
}

pub fn status() -> AgentControlStatus {
    let port = *port_slot().lock().unwrap();
    AgentControlStatus {
        enabled: ENABLED.load(Ordering::SeqCst),
        running: RUNNING.load(Ordering::SeqCst),
        port: if RUNNING.load(Ordering::SeqCst) { port } else { None },
        discovery_path: discovery_file_path().to_string_lossy().to_string(),
    }
}

/// 前端总开关 / 项目路径变化时调用。
pub fn apply(enabled: bool, project_path: Option<String>) -> AgentControlStatus {
    {
        let mut current = project_path_slot().lock().unwrap();
        *current = project_path.unwrap_or_default();
    }
    ENABLED.store(enabled, Ordering::SeqCst);

    if enabled {
        if RUNNING.load(Ordering::SeqCst) {
            refresh_discovery_file();
        } else {
            start_server();
        }
    } else {
        stop_server();
    }
    status()
}

fn start_server() {
    let _guard = start_lock().lock().unwrap();
    if RUNNING.load(Ordering::SeqCst) {
        return;
    }
    let server = match Server::http("127.0.0.1:0") {
        Ok(server) => server,
        Err(err) => {
            eprintln!("[agent-control] 无法绑定本地端口：{err}");
            ENABLED.store(false, Ordering::SeqCst);
            return;
        }
    };
    let port = match server.server_addr().to_ip() {
        Some(addr) => addr.port(),
        None => {
            eprintln!("[agent-control] 未取得本地端口");
            ENABLED.store(false, Ordering::SeqCst);
            return;
        }
    };
    let token = Uuid::new_v4().to_string();
    let stop = Arc::new(AtomicBool::new(false));

    *port_slot().lock().unwrap() = Some(port);
    *token_slot().lock().unwrap() = token.clone();
    *started_at_slot().lock().unwrap() = chrono::Local::now().to_rfc3339();
    *stop_flag_slot().lock().unwrap() = Some(stop.clone());
    RUNNING.store(true, Ordering::SeqCst);
    refresh_discovery_file();
    println!("[agent-control] 本地控制服务已启动：127.0.0.1:{port}");

    thread::spawn(move || run_loop(server, token, stop));
}

fn stop_server() {
    RUNNING.store(false, Ordering::SeqCst);
    if let Some(flag) = stop_flag_slot().lock().unwrap().take() {
        flag.store(true, Ordering::SeqCst);
    }
    *port_slot().lock().unwrap() = None;
    *token_slot().lock().unwrap() = String::new();
    remove_discovery_at(&discovery_file_path());
}

/// 应用退出时清理：停止服务、删除发现文件（进程退出后端口自然释放）。
pub fn shutdown() {
    ENABLED.store(false, Ordering::SeqCst);
    stop_server();
    pending_map().lock().unwrap().clear();
}

fn run_loop(server: Server, token: String, stop: Arc<AtomicBool>) {
    loop {
        if stop.load(Ordering::SeqCst) || !ENABLED.load(Ordering::SeqCst) {
            break;
        }
        match server.recv_timeout(Duration::from_millis(400)) {
            Ok(Some(request)) => {
                let req_token = token.clone();
                thread::spawn(move || handle_http(request, &req_token));
            }
            Ok(None) => continue,
            Err(err) => {
                eprintln!("[agent-control] 接收请求失败：{err}");
                break;
            }
        }
    }
    // 只有当前这一代服务才做收尾，避免旧线程误删新服务的 control.json
    let still_current = {
        let current = token_slot().lock().unwrap().clone();
        current == token
    };
    if still_current {
        RUNNING.store(false, Ordering::SeqCst);
        remove_discovery_at(&discovery_file_path());
        println!("[agent-control] 本地控制服务已停止");
    }
}

fn handle_http(request: Request, token: &str) {
    let url = request.url().to_string();
    let method = request.method().as_str().to_uppercase();

    let path = match normalize_request_path(&url) {
        Ok(path) => path,
        Err((status, message)) => {
            respond_json(request, status, serde_json::json!({ "ok": false, "error": message }));
            return;
        }
    };

    if !is_authorized(request.headers(), token) {
        respond_json(
            request,
            401,
            serde_json::json!({
                "ok": false,
                "error": "未授权：缺少或错误的本机令牌（请确认 Moke 正在运行，必要时重启 Moke）"
            }),
        );
        return;
    }

    let mut request = request;
    let mut body_text = String::new();
    if matches!(method.as_str(), "POST" | "PUT" | "PATCH") {
        if let Err(err) = request.as_reader().read_to_string(&mut body_text) {
            respond_json(
                request,
                400,
                serde_json::json!({ "ok": false, "error": format!("读取请求体失败：{err}") }),
            );
            return;
        }
    }
    let body_json = if body_text.trim().is_empty() {
        serde_json::Value::Null
    } else {
        match serde_json::from_str::<serde_json::Value>(&body_text) {
            Ok(value) => value,
            Err(_) => {
                respond_json(
                    request,
                    400,
                    serde_json::json!({ "ok": false, "error": "请求体不是合法的 JSON" }),
                );
                return;
            }
        }
    };

    let id = Uuid::new_v4().to_string();
    let payload = build_event_payload(&id, &method, &path, body_json);
    let (tx, rx) = mpsc::channel::<serde_json::Value>();
    pending_map().lock().unwrap().insert(id.clone(), tx);

    let app = app_slot().lock().unwrap().clone();
    let emitted = match app {
        Some(app) => app.emit(REQUEST_EVENT, payload),
        None => {
            pending_map().lock().unwrap().remove(&id);
            respond_json(
                request,
                503,
                serde_json::json!({ "ok": false, "error": "请先打开 Moke 桌面应用" }),
            );
            return;
        }
    };
    if let Err(err) = emitted {
        pending_map().lock().unwrap().remove(&id);
        respond_json(
            request,
            503,
            serde_json::json!({ "ok": false, "error": format!("转发到 Moke 界面失败：{err}") }),
        );
        return;
    }

    match rx.recv_timeout(REQUEST_TIMEOUT) {
        Ok(response) => {
            let (status, body) = encode_response(&response);
            respond_raw(request, status, body);
        }
        Err(mpsc::RecvTimeoutError::Timeout) => {
            pending_map().lock().unwrap().remove(&id);
            respond_json(
                request,
                504,
                serde_json::json!({
                    "ok": false,
                    "error": "Moke 界面未在限定时间内响应（可能正忙，或窗口被最小化/挂起）"
                }),
            );
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            pending_map().lock().unwrap().remove(&id);
            respond_json(
                request,
                500,
                serde_json::json!({ "ok": false, "error": "Moke 界面已断开连接" }),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("moke-agent-control-{}-{}", tag, Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn path_allows_only_v1_and_strips_query() {
        assert_eq!(normalize_request_path("/v1/status").unwrap(), "/v1/status");
        assert_eq!(normalize_request_path("/v1/status?x=1").unwrap(), "/v1/status");
        assert_eq!(normalize_request_path("/v1/tasks/t_1/wait/").unwrap(), "/v1/tasks/t_1/wait");
        assert_eq!(normalize_request_path("/status").unwrap_err().0, 404);
        assert_eq!(normalize_request_path("/").unwrap_err().0, 404);
        assert_eq!(normalize_request_path("/v1/../secret").unwrap_err().0, 400);
        assert_eq!(normalize_request_path("/v1//x").unwrap(), "/v1//x");
        assert_eq!(normalize_request_path("/v1/a\\b").unwrap_err().0, 400);
    }

    #[test]
    fn bearer_parsing_is_strict() {
        assert_eq!(parse_bearer("Bearer abc123").as_deref(), Some("abc123"));
        assert_eq!(parse_bearer("bearer   xyz ").as_deref(), Some("xyz"));
        assert_eq!(parse_bearer("Basic abc"), None);
        assert_eq!(parse_bearer("Bearer "), None);
        assert_eq!(parse_bearer("abc123"), None);
    }

    #[test]
    fn authorization_requires_matching_token() {
        let make = |value: &str| Header::from_bytes("Authorization", value.as_bytes()).unwrap();
        let headers = vec![make("Bearer secret-token")];
        assert!(is_authorized(&headers, "secret-token"));
        assert!(!is_authorized(&headers, "other-token"));
        assert!(!is_authorized(&headers, ""));
        assert!(!is_authorized(&[], "secret-token"));
        let wrong_scheme = vec![make("Basic secret-token")];
        assert!(!is_authorized(&wrong_scheme, "secret-token"));
    }

    #[test]
    fn response_encoding_clamps_status_and_keeps_body() {
        let (status, body) = encode_response(&serde_json::json!({
            "status": 201,
            "body": { "ok": true, "value": 1 }
        }));
        assert_eq!(status, 201);
        assert_eq!(body, r#"{"ok":true,"value":1}"#);

        let (status, _) = encode_response(&serde_json::json!({ "status": 9999, "body": {} }));
        assert_eq!(status, 599);
        let (status, body) = encode_response(&serde_json::json!({}));
        assert_eq!(status, 200);
        assert!(body.contains("空响应"));
    }

    #[test]
    fn pending_respond_delivers_to_waiter() {
        let id = format!("req-{}", Uuid::new_v4());
        let (tx, rx) = mpsc::channel::<serde_json::Value>();
        pending_map().lock().unwrap().insert(id.clone(), tx);
        assert!(respond(&id, serde_json::json!({ "status": 200, "body": { "ok": true } })));
        let got = rx.recv_timeout(Duration::from_millis(200)).unwrap();
        assert_eq!(got["status"], 200);
        // 同一个 id 只允许回传一次
        assert!(!respond(&id, serde_json::json!({ "status": 200 })));
    }

    #[test]
    fn discovery_file_roundtrip_and_remove() {
        let dir = temp_dir("discovery");
        let path = dir.join(DISCOVERY_FILE);
        let info = DiscoveryInfo {
            pid: 4242,
            app: "Moke".to_string(),
            port: 51234,
            token: "tok-abc".to_string(),
            project_path: Some("E:/Novel".to_string()),
            started_at: "2026-12-22T10:00:00+08:00".to_string(),
        };
        write_discovery_at(&path, &info).unwrap();
        let raw = std::fs::read_to_string(&path).unwrap();
        assert!(raw.contains("\"projectPath\":\"E:/Novel\""));
        assert!(raw.contains("\"startedAt\""));
        assert_eq!(read_discovery_at(&path), Some(info));

        remove_discovery_at(&path);
        assert!(!path.exists());
        assert_eq!(read_discovery_at(&path), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn discovery_dir_prefers_local_app_data_then_xdg_then_home() {
        assert_eq!(
            discovery_dir_from_env(Some("C:/Users/me/AppData/Local".into()), None, Some("C:/Users/me".into())),
            Some(PathBuf::from("C:/Users/me/AppData/Local").join("Moke"))
        );
        assert_eq!(
            discovery_dir_from_env(None, Some("/home/me/.config".into()), Some("/home/me".into())),
            Some(PathBuf::from("/home/me/.config").join("Moke"))
        );
        assert_eq!(discovery_dir_from_env(None, None, None), None);
    }
}
