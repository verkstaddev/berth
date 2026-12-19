//! Berth desktop shell.
//!
//! The desktop app is a thin Tauri 2 window around the shared local Berth
//! server and web UI. On start it:
//!
//! 1. Reads the server URL from `BERTH_URL` (default `http://127.0.0.1:4317`).
//! 2. If that URL is on loopback and no Berth server answers `/api/health`,
//!    it starts one (`berth serve`, or `node apps/cli/dist/bin.js serve` from
//!    the repo checkout) and keeps the child handle in app state.
//! 3. Navigates the main window to the server URL once it is ready.
//! 4. Stops the child process on exit, but only if this shell started it.
//!
//! The web UI works in any plain browser. This shell is optional.

use std::env;
use std::fs::OpenOptions;
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::Duration;

use tauri::{AppHandle, Manager, RunEvent, Url};

const DEFAULT_SERVER_URL: &str = "http://127.0.0.1:4317";
const DEFAULT_PORT: u16 = 4317;
const CONNECT_TIMEOUT: Duration = Duration::from_millis(350);
const PROBE_TIMEOUT: Duration = Duration::from_millis(700);
const SERVER_READY_POLLS: u32 = 90;
const SERVER_READY_INTERVAL: Duration = Duration::from_millis(150);

/// Child server this shell spawned, if any. A server that was already running
/// before the app opened is never touched on exit.
struct ServerProcess(Mutex<Option<Child>>);

impl ServerProcess {
    fn new() -> Self {
        Self(Mutex::new(None))
    }

    fn set(&self, child: Child) {
        match self.0.lock() {
            Ok(mut guard) => *guard = Some(child),
            Err(_) => eprintln!("[berth] server process lock is poisoned; the child will not be tracked"),
        }
    }

    fn stop(&self) {
        let child = match self.0.lock() {
            Ok(mut guard) => guard.take(),
            Err(_) => None,
        };
        if let Some(mut child) = child {
            let pid = child.id();
            // Ask the server to stop gracefully first so its shutdown hook can
            // terminate agent process groups and close SQLite. SIGKILL would
            // skip that cleanup and could orphan running agents.
            #[cfg(unix)]
            {
                // SAFETY: kill(2) only reads the pid and signal number.
                let sent = unsafe { libc::kill(pid as i32, libc::SIGTERM) };
                if sent == 0 {
                    for _ in 0..50 {
                        match child.try_wait() {
                            Ok(Some(_)) => break,
                            _ => thread::sleep(Duration::from_millis(100)),
                        }
                    }
                }
            }
            if matches!(child.try_wait(), Ok(None)) {
                match child.kill() {
                    Ok(()) => eprintln!("[berth] stopped local server process {pid}"),
                    Err(err) => eprintln!("[berth] could not stop local server process {pid}: {err}"),
                }
            } else {
                eprintln!("[berth] stopped local server process {pid}");
            }
            let _ = child.wait();
        }
    }
}

fn server_url() -> Option<Url> {
    let raw = env::var("BERTH_URL").unwrap_or_default();
    let trimmed = raw.trim();
    let candidate = if trimmed.is_empty() { DEFAULT_SERVER_URL } else { trimmed };
    match Url::parse(candidate) {
        Ok(url) if matches!(url.scheme(), "http" | "https") => Some(url),
        Ok(url) => {
            eprintln!("[berth] BERTH_URL must be http or https (got {}); using {DEFAULT_SERVER_URL}", url.scheme());
            Url::parse(DEFAULT_SERVER_URL).ok()
        }
        Err(err) => {
            eprintln!("[berth] BERTH_URL is not a valid URL ({err}); using {DEFAULT_SERVER_URL}");
            Url::parse(DEFAULT_SERVER_URL).ok()
        }
    }
}

/// Returns the port when `url` points at this machine, so we may start a
/// local server for it. Remote URLs are loaded as-is and never spawn anything.
fn loopback_port(url: &Url) -> Option<u16> {
    // The local server speaks plain HTTP; an https loopback URL is left alone rather than spawning a mismatched server.
    if url.scheme() != "http" {
        return None;
    }
    let host = url.host_str()?;
    let port = url.port_or_known_default().unwrap_or(DEFAULT_PORT);
    if host.eq_ignore_ascii_case("localhost") {
        return Some(port);
    }
    host.parse::<IpAddr>().ok().filter(|ip| ip.is_loopback()).map(|_| port)
}

fn loopback_addr(port: u16) -> SocketAddr {
    SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port)
}

/// Checks whether a Berth server answers `GET /api/health` on the port.
/// Uses a plain TCP socket so the shell needs no HTTP client dependency.
fn probe_berth(port: u16) -> bool {
    let Ok(mut stream) = TcpStream::connect_timeout(&loopback_addr(port), CONNECT_TIMEOUT) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(PROBE_TIMEOUT));
    let _ = stream.set_write_timeout(Some(PROBE_TIMEOUT));
    let request = format!(
        "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut response = Vec::with_capacity(1024);
    let mut chunk = [0u8; 512];
    // Read until we have the status line and (most likely) the small JSON body.
    for _ in 0..4 {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(read) => {
                response.extend_from_slice(&chunk[..read]);
                let text = String::from_utf8_lossy(&response);
                if text.contains("\r\n\r\n") && text.to_ascii_lowercase().contains("berth") {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    let text = String::from_utf8_lossy(&response);
    let status_ok = text
        .lines()
        .next()
        .map(|line| line.starts_with("HTTP/1.") && line.contains(" 200"))
        .unwrap_or(false);
    status_ok && text.contains("\"berth\"") && text.contains("\"ok\":true")
}

/// True when something is listening, even if it is not a Berth server.
fn port_accepts(port: u16) -> bool {
    TcpStream::connect_timeout(&loopback_addr(port), Duration::from_millis(200)).is_ok()
}

fn is_repo_root(dir: &Path) -> bool {
    dir.join("apps").join("cli").join("dist").join("bin.js").is_file()
}

/// Finds the Berth checkout from `BERTH_REPO_ROOT`, the current directory, or
/// the running executable's path (covers `cargo run` and bundled layouts in a
/// development checkout).
fn repo_root() -> Option<PathBuf> {
    if let Some(raw) = env::var_os("BERTH_REPO_ROOT") {
        let candidate = PathBuf::from(raw);
        if is_repo_root(&candidate) {
            return Some(candidate);
        }
    }
    let mut starts: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = env::current_dir() {
        starts.push(cwd);
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(dir) = exe.parent() {
            starts.push(dir.to_path_buf());
        }
    }
    for start in starts {
        let mut cursor: Option<&Path> = Some(start.as_path());
        while let Some(dir) = cursor {
            if is_repo_root(dir) {
                return Some(dir.to_path_buf());
            }
            cursor = dir.parent();
        }
    }
    None
}

/// Resolves how to start the local server:
/// 1. `BERTH_SERVER_BIN` if set (run with `serve`).
/// 2. A `berth` binary sitting next to the desktop executable.
/// 3. `node apps/cli/dist/bin.js serve` from the checkout (`BERTH_NODE`
///    overrides the node binary; the build requires Node 24+).
/// 4. `berth serve` from `PATH`.
fn local_server_command() -> (String, Vec<String>) {
    if let Ok(raw) = env::var("BERTH_SERVER_BIN") {
        let bin = raw.trim();
        if !bin.is_empty() {
            return (bin.to_string(), vec!["serve".to_string()]);
        }
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(dir) = exe.parent() {
            for name in ["berth", "berth.exe"] {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return (candidate.to_string_lossy().into_owned(), vec!["serve".to_string()]);
                }
            }
        }
    }
    if let Some(root) = repo_root() {
        let script = root.join("apps").join("cli").join("dist").join("bin.js");
        let node = env::var("BERTH_NODE")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| "node".to_string());
        return (
            node,
            vec![script.to_string_lossy().into_owned(), "serve".to_string()],
        );
    }
    ("berth".to_string(), vec!["serve".to_string()])
}

fn spawn_local_server(port: u16) -> Option<Child> {
    let (program, args) = local_server_command();
    let mut command = Command::new(&program);
    command
        .args(&args)
        .stdin(Stdio::null())
        .env("BERTH_PORT", port.to_string());
    let log_path = env::var_os("BERTH_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| env::temp_dir().join("berth"))
        .join("desktop-server.log");
    if let Some(parent) = log_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    match OpenOptions::new().create(true).append(true).open(&log_path) {
        Ok(file) => {
            let stderr = file.try_clone().map(Stdio::from).unwrap_or_else(|_| Stdio::null());
            command.stdout(Stdio::from(file)).stderr(stderr);
        }
        Err(_) => {
            command.stdout(Stdio::null()).stderr(Stdio::null());
        }
    }
    if env::var_os("BERTH_HOST").is_none() {
        command.env("BERTH_HOST", "127.0.0.1");
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    match command.spawn() {
        Ok(child) => {
            eprintln!("[berth] started local server (`{program}` {}) pid {}", args.join(" "), child.id());
            Some(child)
        }
        Err(err) => {
            eprintln!(
                "[berth] could not start a local server with `{program}`: {err}. Start Berth yourself (`berth serve` or `pnpm start`) and reopen the app."
            );
            None
        }
    }
}

fn wait_for_server(port: u16) -> bool {
    for _ in 0..SERVER_READY_POLLS {
        if probe_berth(port) {
            return true;
        }
        thread::sleep(SERVER_READY_INTERVAL);
    }
    false
}

fn show_main(app: &AppHandle, url: &Url) {
    let Some(window) = app.get_webview_window("main") else {
        eprintln!("[berth] the main window is not available");
        return;
    };
    if let Err(err) = window.navigate(url.clone()) {
        eprintln!("[berth] could not open {url} in the main window: {err}");
    }
    if let Err(err) = window.show() {
        eprintln!("[berth] could not show the main window: {err}");
    }
    let _ = window.set_focus();
}

fn run_shell(app: &AppHandle, url: Url) {
    let Some(port) = loopback_port(&url) else {
        eprintln!("[berth] using remote server {url}");
        show_main(app, &url);
        return;
    };

    if probe_berth(port) {
        eprintln!("[berth] connected to the running local server on 127.0.0.1:{port}");
        show_main(app, &url);
        return;
    }

    if port_accepts(port) {
        eprintln!("[berth] port {port} is used by another service; opening {url} without starting a server");
        show_main(app, &url);
        return;
    }

    let Some(child) = spawn_local_server(port) else {
        // Show the window anyway so the user sees the connection error instead
        // of a window that never appears.
        show_main(app, &url);
        return;
    };
    if let Some(state) = app.try_state::<ServerProcess>() {
        state.set(child);
    }

    let handle = app.clone();
    let target = url.clone();
    thread::spawn(move || {
        if !wait_for_server(port) {
            eprintln!(
                "[berth] the local server did not answer on 127.0.0.1:{port} in time; opening the window anyway"
            );
        }
        let nav_handle = handle.clone();
        let nav_url = target.clone();
        if let Err(err) = handle.run_on_main_thread(move || show_main(&nav_handle, &nav_url)) {
            eprintln!("[berth] could not schedule the main window update: {err}");
        }
    });
}

pub fn run() {
    let builder = tauri::Builder::default()
        .manage(ServerProcess::new())
        .setup(|app| {
            let handle = app.handle().clone();
            match server_url() {
                Some(url) => run_shell(&handle, url),
                None => eprintln!("[berth] no usable server URL; the window will stay hidden"),
            }
            Ok(())
        });

    match builder.build(tauri::generate_context!()) {
        Ok(app) => app.run(|app_handle, event| {
            if matches!(event, RunEvent::Exit) {
                if let Some(state) = app_handle.try_state::<ServerProcess>() {
                    state.stop();
                }
            }
        }),
        Err(err) => eprintln!("[berth] failed to start the desktop shell: {err}"),
    }
}
