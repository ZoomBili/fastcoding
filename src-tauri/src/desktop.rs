// FastCoding desktop entry point (Tauri v2 native window).
//
// Runs the same embedded FastCoding server in-process on 127.0.0.1 and opens
// the Svelte UI in a native WebView window (no browser chrome). Data lives in
// ~/.opencovibe so the desktop app and the web server share sessions/settings.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::{Path, PathBuf};
use std::time::Duration;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

fn load_or_create_token(data_dir: &Path) -> std::io::Result<String> {
    let path = data_dir.join("desktop-token");
    if let Ok(existing) = std::fs::read_to_string(&path) {
        let trimmed = existing.trim().to_string();
        if trimmed.len() >= 16 {
            return Ok(trimmed);
        }
    }
    use rand::Rng;
    let token: String = rand::thread_rng()
        .sample_iter(&rand::distributions::Alphanumeric)
        .take(32)
        .map(char::from)
        .collect();
    std::fs::create_dir_all(data_dir)?;
    std::fs::write(&path, format!("{token}\n"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
    }
    Ok(token)
}

fn port_is_free(port: u16) -> bool {
    std::net::TcpListener::bind(("127.0.0.1", port)).is_ok()
}

fn choose_port() -> Option<u16> {
    if let Ok(raw) = std::env::var("FASTCODING_PORT") {
        if let Ok(port) = raw.parse::<u16>() {
            if port_is_free(port) {
                return Some(port);
            }
        }
    }
    (9476..=9495).find(|port| port_is_free(*port))
}

fn show_main_window(handle: &tauri::AppHandle) {
    if let Some(window) = handle.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn main() {
    env_logger::Builder::from_env(
        env_logger::Env::default().default_filter_or("opencovibe_server=info,warn,fastcoding=info"),
    )
    .format_timestamp_millis()
    .init();

    let home = opencovibe_server::storage::home_dir()
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    let data_dir = home.join(".opencovibe");
    let token = match load_or_create_token(&data_dir) {
        Ok(token) => token,
        Err(error) => {
            log::error!("failed to prepare desktop token: {error}");
            eprintln!("FastCoding failed to prepare desktop token: {error}");
            std::process::exit(1);
        }
    };
    let Some(port) = choose_port() else {
        log::error!("no free local port between 9476 and 9495");
        eprintln!("FastCoding: no free local port between 9476 and 9495");
        std::process::exit(1);
    };

    // In-process local server: loopback only, signed-in launch URL below.
    std::env::set_var("OPENCOVIBE_BIND", "127.0.0.1");
    std::env::set_var("OPENCOVIBE_PORT", port.to_string());
    std::env::set_var("OPENCOVIBE_TOKEN", &token);
    // Web background push uses OS notifications only via the browser; keep logs in the terminal.
    std::thread::Builder::new()
        .name("fastcoding-server".to_string())
        .spawn(move || {
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .expect("failed to build tokio runtime");
            runtime.block_on(async move {
                if let Err(error) = opencovibe_server::web_server::serve_from_env().await {
                    log::error!("FastCoding server stopped: {error}");
                }
            });
        })
        .expect("failed to spawn server thread");

    let launch_url = format!("http://127.0.0.1:{port}/login?token={token}&remember=1");
    let parsed_url = url::Url::parse(&launch_url).expect("valid local launch url");

    let app = tauri::Builder::default()
        .menu(|handle| {
            let app_menu = Submenu::with_items(
                handle,
                "FastCoding",
                true,
                &[
                    &PredefinedMenuItem::about(handle, Some("About FastCoding"), None)?,
                    &PredefinedMenuItem::separator(handle)?,
                    &PredefinedMenuItem::hide(handle, None)?,
                    &PredefinedMenuItem::hide_others(handle, None)?,
                    &PredefinedMenuItem::show_all(handle, None)?,
                    &PredefinedMenuItem::separator(handle)?,
                    &PredefinedMenuItem::quit(handle, Some("Quit FastCoding"))?,
                ],
            )?;
            let edit_menu = Submenu::with_items(
                handle,
                "Edit",
                true,
                &[
                    &PredefinedMenuItem::undo(handle, None)?,
                    &PredefinedMenuItem::redo(handle, None)?,
                    &PredefinedMenuItem::separator(handle)?,
                    &PredefinedMenuItem::cut(handle, None)?,
                    &PredefinedMenuItem::copy(handle, None)?,
                    &PredefinedMenuItem::paste(handle, None)?,
                    &PredefinedMenuItem::select_all(handle, None)?,
                ],
            )?;
            let view_menu = Submenu::with_items(
                handle,
                "View",
                true,
                &[
                    &MenuItem::with_id(handle, "reload", "Reload", true, Some("CmdOrCtrl+R"))?,
                    &MenuItem::with_id(
                        handle,
                        "open-external",
                        "Open in Browser",
                        true,
                        Some("CmdOrCtrl+Shift+O"),
                    )?,
                    &PredefinedMenuItem::separator(handle)?,
                    &PredefinedMenuItem::fullscreen(handle, None)?,
                ],
            )?;
            let window_menu = Submenu::with_items(
                handle,
                "Window",
                true,
                &[
                    &PredefinedMenuItem::minimize(handle, None)?,
                    &PredefinedMenuItem::maximize(handle, None)?,
                    &PredefinedMenuItem::close_window(handle, None)?,
                ],
            )?;
            Menu::with_items(handle, &[&app_menu, &edit_menu, &view_menu, &window_menu])
        })
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "reload" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.eval("window.location.reload()");
                }
            }
            "open-external" => {
                let url = launch_url_for_external(port, &token);
                #[cfg(target_os = "macos")]
                {
                    let _ = std::process::Command::new("open").arg(&url).spawn();
                }
                #[cfg(not(target_os = "macos"))]
                {
                    let _ = &url;
                }
            }
            _ => {}
        })
        .setup(move |app| {
            let handle = app.handle().clone();

            // Tray: left click shows the window, menu has Show / Quit.
            // Uses the glyph-only template PNG so macOS tints it automatically.
            let tray_icon =
                tauri::image::Image::from_bytes(include_bytes!("../icons/tray-icon.png"))
                    .expect("failed to load tray icon");
            let show_item =
                MenuItem::with_id(app, "tray-show", "Show FastCoding", true, None::<&str>)?;
            let quit_item =
                MenuItem::with_id(app, "tray-quit", "Quit FastCoding", true, None::<&str>)?;
            let tray_menu = Menu::with_items(app, &[&show_item, &quit_item])?;
            TrayIconBuilder::new()
                .icon_templated(tray_icon)
                .menu(&tray_menu)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "tray-show" => show_main_window(app),
                    "tray-quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                })
                .build(app)?;

            // Create the window once the embedded server answers on loopback.
            tauri::async_runtime::spawn(async move {
                for _ in 0..160 {
                    if tokio::net::TcpStream::connect(("127.0.0.1", port))
                        .await
                        .is_ok()
                    {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                let builder =
                    WebviewWindowBuilder::new(&handle, "main", WebviewUrl::External(parsed_url))
                        .title("FastCoding")
                        .inner_size(1440.0, 920.0)
                        .min_inner_size(960.0, 640.0)
                        .center();
                if let Err(error) = builder.build() {
                    log::error!("failed to create main window: {error}");
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                if window.label() == "main" {
                    // Closing the window exits the app (and the in-process server).
                    window.app_handle().exit(0);
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building FastCoding");

    app.run(|app_handle, event| {
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen {
            has_visible_windows,
            ..
        } = event
        {
            if !has_visible_windows {
                show_main_window(app_handle);
            }
        }
        let _ = app_handle;
    });
}

fn launch_url_for_external(port: u16, token: &str) -> String {
    format!("http://127.0.0.1:{port}/login?token={token}&remember=1")
}
