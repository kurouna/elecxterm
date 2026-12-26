use crate::pty_manager::{home_dir, PtyCreateOptions, PtyResizeOptions, SharedPtyManager};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use tauri::ipc::{Channel, InvokeResponseBody};

/// `pty-exit-{id}` イベントのペイロード
#[derive(Serialize, Clone)]
struct PtyExitPayload {
    code: Option<u32>,
}

/// PTYインスタンスを新規作成するコマンド。実際に起動したシェル名を返す。
/// on_data: PTY 出力を生バイトでフロントへ流す Channel（JSON 化を避ける高速経路）
#[tauri::command]
pub async fn create_pty(
    app_handle: AppHandle,
    state: State<'_, SharedPtyManager>,
    options: PtyCreateOptions,
    on_data: Channel<InvokeResponseBody>,
) -> Result<String, String> {
    let exit_event = format!("pty-exit-{}", options.id);
    let on_exit = move |code| {
        let _ = app_handle.emit(&exit_event, PtyExitPayload { code });
    };
    state.create_pty(options, on_data, on_exit).await.map_err(|e| e.to_string())
}

/// PTYに入力データを書き込むコマンド
#[tauri::command]
pub async fn write_pty(
    state: State<'_, SharedPtyManager>,
    id: String,
    data: Vec<u8>,
) -> Result<(), String> {
    state.write_to_pty(&id, data).await.map_err(|e| e.to_string())
}

/// PTYのサイズを変更するコマンド
#[tauri::command]
pub async fn resize_pty(
    state: State<'_, SharedPtyManager>,
    options: PtyResizeOptions,
) -> Result<(), String> {
    state.resize_pty(&options.id, options.rows, options.cols).await.map_err(|e| e.to_string())
}

/// 開始ディレクトリ未指定時の既定値（ホームディレクトリ）。
/// アプリ自体のカレントディレクトリはインストール先や System32 になりうるため使わない。
#[tauri::command]
pub async fn get_default_cwd() -> Result<String, String> {
    // ホームがネットワーク上にあると確認に時間が掛かるので、非同期のワーカーを塞がない
    tauri::async_runtime::spawn_blocking(|| home_dir().or_else(|| std::env::current_dir().ok()))
        .await
        .map_err(|e| e.to_string())?
        .map(|p| p.to_string_lossy().into_owned())
        .ok_or_else(|| "Failed to resolve default directory".to_string())
}

/// Windows のビルド番号。xterm.js が ConPTY の版ごとの挙動に合わせるために使う。
#[tauri::command]
pub fn get_windows_build() -> Option<u32> {
    #[cfg(windows)]
    return Some(windows_version::OsVersion::current().build);
    #[cfg(not(windows))]
    None
}

/// フロントが出力を処理し終えた量（バイト数）を受け取るコマンド
#[tauri::command]
pub fn ack_pty(state: State<'_, SharedPtyManager>, id: String, bytes: usize) {
    state.acknowledge(&id, bytes);
}

/// PTYインスタンスを破棄するコマンド
#[tauri::command]
pub async fn destroy_pty(
    state: State<'_, SharedPtyManager>,
    id: String,
) -> Result<(), String> {
    state.destroy_pty(&id).await.map_err(|e| e.to_string())
}
