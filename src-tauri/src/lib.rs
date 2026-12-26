mod commands;
mod flow_control;
mod pty_manager;

use pty_manager::{create_shared_pty_manager, SharedPtyManager};
use tauri::webview::PageLoadEvent;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let pty_manager = create_shared_pty_manager();

    let builder = tauri::Builder::default();
    // 二重に起動すると設定ファイル（タブの構成）を互いに上書きするので、既にあるウィンドウを前に出す。
    // 開発版はインストール済みの版と並べて動かすため対象外。最初に登録するのがプラグインの決まり
    #[cfg(not(debug_assertions))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }));

    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_notification::init())
        .manage(pty_manager)
        .on_page_load(|webview, payload| {
            // 読み直しで前のページのシェルが残らないようにする（最初の読み込みでは何も無い）
            if payload.event() == PageLoadEvent::Started {
                webview.state::<SharedPtyManager>().destroy_all();
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::create_pty,
            commands::write_pty,
            commands::resize_pty,
            commands::destroy_pty,
            commands::get_default_cwd,
            commands::get_windows_build,
            commands::ack_pty,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    /// フロントが呼ぶウィンドウ操作は、許可が無いと黙って失敗する
    #[test]
    fn the_window_may_be_shown() {
        let capability = include_str!("../capabilities/default.json");
        assert!(capability.contains("\"core:window:allow-show\""));
    }
}
