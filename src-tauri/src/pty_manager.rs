// Child / ChildKiller はトレイトオブジェクト経由のメソッド解決（wait / clone_killer / kill）に必要
use portable_pty::{Child, ChildKiller, CommandBuilder, MasterPty, NativePtySystem, PtyPair, PtySize, PtySystem};
use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tauri::ipc::{Channel, InvokeResponseBody};
use crate::flow_control::FlowControl;
use dashmap::DashMap;
use thiserror::Error;
use parking_lot::Mutex;

/// 同時に保持できる PTY の上限。フロント側の MAX_PANES を超える値だが、
/// フロントの不具合やレース時に無制限にプロセスが生成されるのを防ぐ最後の砦。
const MAX_INSTANCES: usize = 64;

/// PTY 出力の読み取りバッファ。大量出力時に IPC 回数を減らすため大きめに取る。
const READ_BUFFER_SIZE: usize = 16 * 1024;

/// シェル統合（カレントディレクトリ通知）を無効化するための環境変数
const NO_SHELL_INTEGRATION_ENV: &str = "ELECXTERM_NO_SHELL_INTEGRATION";

/// PowerShell の prompt 関数をラップし、プロンプト表示のたびに
/// - OSC 133;D;<終了コード>（直前のコマンドの終了）
/// - OSC 133;A（プロンプト開始）/ OSC 133;B（プロンプト終了 = 入力開始位置）
/// - OSC 9;9（カレントディレクトリ）
///
/// を送らせるスクリプト。プロファイル（oh-my-posh 等）が定義した prompt を壊さないよう、
/// 既存の関数を呼び出した結果の前後に付け足すだけにする。`$?` は最初に読まないと上書きされる。
/// `$LASTEXITCODE` はコマンドレットが失敗しても前の外部コマンドの値のまま残るので、`$Error` に新しい
/// エラーが積まれていれば（＝コマンドレットの失敗なら）使わずに 1 とする。
/// 元の prompt も `$?` を見る（失敗を色で示すなど）ので、呼ぶ直前に失敗の状態へ戻しておく。
/// プロファイルの Set-StrictMode はここにも及ぶ。未定義の変数（最初の外部コマンドまでの `$LASTEXITCODE`）や
/// 無いプロパティ（`$Error` には ErrorRecord でないものも積まれる）を読むと、プロンプトごと失敗する。
const PWSH_INTEGRATION_SCRIPT: &str = r#"
$global:__elecxtermError = $null
$global:__elecxtermPrompt = $function:prompt
function global:prompt {
  $ok = $?
  $err = if ($global:Error.Count) { $global:Error[0] }
  $cmdletFailed = $null -ne $err -and -not [object]::ReferenceEquals($err, $global:__elecxtermError) -and
    -not ($err -is [System.Management.Automation.ErrorRecord] -and
      $err.FullyQualifiedErrorId -match '^(NativeCommandError|ProgramExitedWithNonZeroCode)')
  $last = if (Test-Path variable:global:LASTEXITCODE) { $global:LASTEXITCODE }
  $code = if ($ok) { 0 } elseif ($last -and -not $cmdletFailed) { $last } else { 1 }
  if (-not $ok) { Write-Error 'failed' -ErrorAction Ignore }
  $out = & $global:__elecxtermPrompt
  $global:__elecxtermError = if ($global:Error.Count) { $global:Error[0] }
  $e = [char]27
  $loc = $executionContext.SessionState.Path.CurrentLocation
  $cwd = if ($loc.Provider.Name -eq 'FileSystem') { "$e]9;9;$($loc.ProviderPath)$e\" } else { '' }
  "$e]133;D;$code$e\$e]133;A$e\$cwd" + ($out -join '') + "$e]133;B$e\"
}
"#;

#[derive(Error, Debug)]
pub enum PtyError {
    #[error("PTY not found: {0}")]
    NotFound(String),
    #[error("Too many PTY instances (max {0})")]
    TooManyInstances(usize),
    #[error("Failed to {0}: {1}")]
    Internal(String, String),
}

/// PTYインスタンスごとの情報を保持する構造体。
/// 子プロセス本体は終了監視スレッドが所有して `wait()` でブロックするため、
/// ここでは kill 専用のハンドル（ChildKiller）だけを持つ。これによりポーリング不要で
/// 終了を検知しつつ、破棄時はいつでも kill できる。
struct PtyInstance {
    writer: Mutex<Box<dyn Write + Send>>,
    /// PTY 本体と、最後に適用したサイズ (rows, cols)
    master: Mutex<(Box<dyn MasterPty + Send>, (u16, u16))>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    flow: Arc<FlowControl>,
}

impl PtyInstance {
    /// 子プロセスを止めて片付ける。ClosePseudoConsole（master の drop）は出力が掃けるまで
    /// ブロックしうるため、blocking スレッドから呼ぶ。
    fn shut_down(self: Arc<Self>) {
        // 書き込みの途中などで他にも持ち主がいれば drop はまだ起きないので、待たずに止める
        self.stop();
    }

    fn stop(&self) {
        // 流量制御で止まっている読み取りスレッドを動かす
        self.flow.close();
        // 既に終了していれば kill は失敗するが、その場合は何もする必要がない
        let _ = self.killer.lock().kill();
    }
}

/// アプリの終了など、`shut_down` を通らずに手放されたときも、読み取りスレッドを待たせたままにしない
impl Drop for PtyInstance {
    fn drop(&mut self) {
        self.stop();
    }
}

/// PTYマネージャー: 複数のPTYインスタンスを非同期管理
pub struct PtyManager {
    max_instances: usize,
    // スレッドセーフなマップ。個別のキー操作で全体がロックされない
    instances: DashMap<String, Arc<PtyInstance>>,
    /// 起動の途中で、まだ `instances` に無い PTY の数
    starting: AtomicUsize,
    /// `destroy_all` のたびに進む番号。起動の途中で読み直されたことを知るため
    epoch: AtomicUsize,
}

/// 起動中の 1 つ分。成功・失敗・中断のどれで抜けても数を戻す
struct Starting<'a>(&'a AtomicUsize);

impl Drop for Starting<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

#[derive(Serialize, Deserialize, Clone)]
pub struct PtyCreateOptions {
    pub id: String,
    pub cwd: Option<String>,
    pub shell: Option<String>,
    pub rows: Option<u16>,
    pub cols: Option<u16>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct PtyResizeOptions {
    pub id: String,
    pub rows: u16,
    pub cols: u16,
}

impl PtyManager {
    pub fn new() -> Self {
        Self::with_limit(MAX_INSTANCES)
    }

    fn with_limit(max_instances: usize) -> Self {
        PtyManager {
            max_instances,
            instances: DashMap::new(),
            starting: AtomicUsize::new(0),
            epoch: AtomicUsize::new(0),
        }
    }

    /// 新しいPTYインスタンスを生成し、出力をフロントエンドにストリームする。
    /// シェルが終わったら `on_exit` に終了コードを渡す。
    /// 戻り値は実際に起動したシェル（pwsh が無い場合のフォールバックを反映）。
    pub async fn create_pty(
        &self,
        options: PtyCreateOptions,
        on_data: Channel<InvokeResponseBody>,
        on_exit: impl FnOnce(Option<u32>) + Send + 'static,
    ) -> Result<String, PtyError> {
        let epoch = self.epoch.load(Ordering::SeqCst);
        // 同じ ID が残っているのはフロントがリロードされた場合だけ。古い PTY は
        // もう誰も出力を受け取れないので、破棄して作り直す。
        if self.instances.contains_key(&options.id) {
            self.destroy_pty(&options.id).await?;
        }
        // 先に数えてから確かめるので、同時に呼ばれても上限を超えない
        let others = self.starting.fetch_add(1, Ordering::SeqCst);
        let starting = Starting(&self.starting);
        if self.instances.len() + others >= self.max_instances {
            return Err(PtyError::TooManyInstances(self.max_instances));
        }

        let rows = options.rows.unwrap_or(24).max(1);
        let cols = options.cols.unwrap_or(80).max(1);
        let requested_shell = options.shell.clone().unwrap_or_else(default_shell);
        let requested_cwd = options.cwd.clone();

        struct Spawned {
            master: Box<dyn MasterPty + Send>,
            reader: Box<dyn Read + Send>,
            writer: Box<dyn Write + Send>,
            child: Box<dyn Child + Send>,
            shell: String,
        }
        let Spawned { master, mut reader, writer, mut child, shell } = tauri::async_runtime::spawn_blocking(move || -> Result<Spawned, String> {
            // 切断されたネットワークドライブでは確認に数秒掛かるので、ここ（blocking スレッド）で行う
            let cwd = requested_cwd
                .filter(|p| Path::new(p).is_dir())
                .or_else(|| home_dir().map(|p| p.to_string_lossy().into_owned()));

            let PtyPair { slave, master } = NativePtySystem::default()
                .openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
                .map_err(|e| e.to_string())?;
            // 失敗しうるものはシェルを起動する前に済ませ、起動したのに使えないシェルを残さない
            let reader = master.try_clone_reader().map_err(|e| e.to_string())?;
            let writer = master.take_writer().map_err(|e| e.to_string())?;

            // pwsh (PowerShell 7) が未インストールの環境では Windows PowerShell に落とす
            let mut candidates = vec![requested_shell.clone()];
            if is_shell(&requested_shell, "pwsh") {
                candidates.push("powershell.exe".to_string());
            }

            let mut last_err = String::new();
            for shell in candidates {
                match slave.spawn_command(build_command(&shell, cwd.as_deref())) {
                    // slave はここで閉じる（保持すると Unix では EOF が届かない）
                    Ok(child) => return Ok(Spawned { master, reader, writer, child, shell }),
                    Err(e) => last_err = format!("{shell}: {e}"),
                }
            }
            Err(last_err)
        })
        .await
        .map_err(|e| PtyError::Internal("spawn_blocking".into(), e.to_string()))?
        .map_err(|e| PtyError::Internal("start shell".into(), e))?;

        let killer = child.clone_killer();

        let pty_id = options.id.clone();
        let instance = Arc::new(PtyInstance {
            writer: Mutex::new(writer),
            master: Mutex::new((master, (rows, cols))),
            killer: Mutex::new(killer),
            flow: Arc::new(FlowControl::default()),
        });
        let flow = Arc::clone(&instance.flow);
        if let Some(replaced) = self.instances.insert(pty_id.clone(), Arc::clone(&instance)) {
            tauri::async_runtime::spawn_blocking(move || replaced.shut_down());
        }
        // ここからは instances の方で数える
        drop(starting);
        // 起動を待つ間にページが読み直されていたら、このシェルの受け手はもういない。
        // 登録の後に見るので、destroy_all とどちらが先でも必ず片付く
        if self.epoch.load(Ordering::SeqCst) != epoch {
            self.instances.remove_if(&pty_id, |_, current| Arc::ptr_eq(current, &instance));
            tauri::async_runtime::spawn_blocking(move || instance.shut_down());
            return Err(PtyError::Internal("start shell".into(), "the page was reloaded".into()));
        }
        drop(instance);

        // 出力読み取りスレッド。ブロッキング read を専用スレッドで回すことで、
        // チャンクごとに tokio の blocking プールへタスクを投げるコストを避ける。
        // master が drop される（destroy）と EOF / エラーで抜ける。
        let spawn_reader = std::thread::Builder::new()
            .name(format!("pty-read-{pty_id}"))
            .spawn(move || {
                let mut buf = vec![0u8; READ_BUFFER_SIZE];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            // 生バイトを Channel で転送する（JSON 配列化を避ける高速経路）。
                            // 受信側（フロントのペイン）が消えていれば読み続ける意味はない。
                            if on_data.send(InvokeResponseBody::Raw(buf[..n].to_vec())).is_err() {
                                break;
                            }
                            flow.sent(n);
                        }
                    }
                }
            });

        // 子プロセス終了監視スレッド。子プロセスを所有して wait() でブロックする
        // （kill は ChildKiller 経由で行えるのでロック競合は起きない）。
        let spawn_waiter = std::thread::Builder::new()
            .name(format!("pty-wait-{pty_id}"))
            .spawn(move || {
                on_exit(child.wait().ok().map(|status| status.exit_code()));
            });

        if let Err(e) = spawn_reader.and(spawn_waiter) {
            let _ = self.destroy_pty(&pty_id).await;
            return Err(PtyError::Internal("spawn thread".into(), e.to_string()));
        }

        Ok(shell)
    }

    pub async fn write_to_pty(&self, id: &str, data: Vec<u8>) -> Result<(), PtyError> {
        let instance = self.get_instance(id)?;

        tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
            let mut writer = instance.writer.lock();
            writer.write_all(&data).map_err(|e| e.to_string())?;
            writer.flush().map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| PtyError::Internal("spawn_blocking".into(), e.to_string()))?
        .map_err(|e| PtyError::Internal("write data".into(), e))
    }

    pub async fn resize_pty(&self, id: &str, rows: u16, cols: u16) -> Result<(), PtyError> {
        // 0 を渡すと一部の端末アプリが異常動作するため下限を 1 にする
        let rows = rows.max(1);
        let cols = cols.max(1);
        let instance = self.get_instance(id)?;

        tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
            let mut guard = instance.master.lock();
            let (master, size) = &mut *guard;
            if *size == (rows, cols) {
                return Ok(());
            }
            master
                .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
                .map_err(|e| e.to_string())?;
            *size = (rows, cols);
            Ok(())
        })
        .await
        .map_err(|e| PtyError::Internal("spawn_blocking".into(), e.to_string()))?
        .map_err(|e| PtyError::Internal("resize".into(), e))
    }

    /// PTY を破棄する。子プロセスを明示的に kill するため、実行中のコマンドが
    /// ペインを閉じた後も生き残ることがない。存在しない ID に対しては冪等に成功する
    /// （フロントは終了済みペインに対しても destroy を呼ぶため）。
    pub async fn destroy_pty(&self, id: &str) -> Result<(), PtyError> {
        let Some((_, instance)) = self.instances.remove(id) else {
            return Ok(());
        };

        tauri::async_runtime::spawn_blocking(move || instance.shut_down())
            .await
            .map_err(|e| PtyError::Internal("spawn_blocking".into(), e.to_string()))
    }

    /// フロントが出力を処理し終えた量を受け取る（流量制御）
    pub fn acknowledge(&self, id: &str, bytes: usize) {
        if let Some(instance) = self.instances.get(id) {
            instance.flow.acknowledged(bytes);
        }
    }

    /// すべての PTY を破棄する。ページが読み直されると出力の受け手がいなくなり、
    /// 再起動したシェル（`_rN`）のように、誰も ID を知らない PTY も残るため。
    pub fn destroy_all(&self) {
        self.epoch.fetch_add(1, Ordering::SeqCst);
        let ids: Vec<String> = self.instances.iter().map(|entry| entry.key().clone()).collect();
        for (_, instance) in ids.iter().filter_map(|id| self.instances.remove(id)) {
            tauri::async_runtime::spawn_blocking(move || instance.shut_down());
        }
    }

    fn get_instance(&self, id: &str) -> Result<Arc<PtyInstance>, PtyError> {
        self.instances
            .get(id)
            .map(|entry| Arc::clone(entry.value()))
            .ok_or_else(|| PtyError::NotFound(id.to_string()))
    }
}

/// シェルの実行ファイル名が `name`（拡張子なし）と一致するか
fn is_shell(shell: &str, name: &str) -> bool {
    Path::new(shell)
        .file_stem()
        .map(|stem| stem.to_string_lossy().eq_ignore_ascii_case(name))
        .unwrap_or(false)
}

/// シェルごとの起動コマンドを組み立てる。cmd / PowerShell には、
/// プロンプトのたびにカレントディレクトリを OSC 9;9 で通知させる
/// 「シェル統合」を仕込む（Windows Terminal と同じ方式）。
fn build_command(shell: &str, cwd: Option<&str>) -> CommandBuilder {
    let mut cmd = CommandBuilder::new(shell);
    if let Some(cwd) = cwd {
        cmd.cwd(cwd);
    }
    cmd.env("TERM_PROGRAM", "elecxterm");
    cmd.env("TERM_PROGRAM_VERSION", env!("CARGO_PKG_VERSION"));
    cmd.env("COLORTERM", "truecolor");

    if std::env::var_os(NO_SHELL_INTEGRATION_ENV).is_some() {
        return cmd;
    }

    if is_shell(shell, "cmd") {
        // cmd の PROMPT は表示のたびに展開される。終了コードは取れないので 133;D は値なし。
        // 利用者が既にシェル統合を設定している場合は触らない
        let prompt = std::env::var("PROMPT").unwrap_or_else(|_| "$P$G".to_string());
        if !prompt.contains("]9;9;") && !prompt.contains("]133;") {
            cmd.env("PROMPT", format!(r"$e]133;D$e\$e]133;A$e\$e]9;9;$P$e\{prompt}$e]133;B$e\"));
        }
    } else if is_shell(shell, "pwsh") || is_shell(shell, "powershell") {
        // -EncodedCommand は UTF-16LE の Base64。引用符のエスケープ問題を避けられる
        cmd.args(["-NoLogo", "-NoExit", "-EncodedCommand", encode_script(PWSH_INTEGRATION_SCRIPT).as_str()]);
    }
    cmd
}

fn encode_script(script: &str) -> String {
    let utf16: Vec<u8> = script.encode_utf16().flat_map(|unit| unit.to_le_bytes()).collect();
    base64_encode(&utf16)
}

fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (u32::from(chunk[0]) << 16)
            | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
            | u32::from(*chunk.get(2).unwrap_or(&0));
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(TABLE[((n >> (18 - 6 * i)) & 0x3f) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

pub fn home_dir() -> Option<PathBuf> {
    let var = if cfg!(target_os = "windows") { "USERPROFILE" } else { "HOME" };
    std::env::var_os(var).map(PathBuf::from).filter(|p| p.is_dir())
}

fn default_shell() -> String {
    if cfg!(target_os = "windows") {
        "cmd.exe".to_string()
    } else {
        std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".to_string())
    }
}

pub type SharedPtyManager = Arc<PtyManager>;

pub fn create_shared_pty_manager() -> SharedPtyManager {
    Arc::new(PtyManager::new())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_reference() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }

    /// 実際のシェルを ConPTY で起動し、シェル統合のエスケープシーケンスが出ることを確かめる。
    /// 端末環境に依存するので通常は実行しない（`cargo test -- --ignored` で実行）。
    #[cfg(windows)]
    fn run_shell(shell: &str, input: &str) -> String {
        run_command(build_command(shell, None), input)
    }

    #[cfg(windows)]
    fn run_command(command: CommandBuilder, input: &str) -> String {
        use std::sync::mpsc;
        let pair = NativePtySystem::default()
            .openpty(PtySize { rows: 30, cols: 120, pixel_width: 0, pixel_height: 0 })
            .expect("openpty");
        let mut child = pair.slave.spawn_command(command).expect("spawn");
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().expect("reader");
        let mut writer = pair.master.take_writer().expect("writer");
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 || tx.send(buf[..n].to_vec()).is_err() {
                    break;
                }
            }
        });
        // ConPTY は起動直後に端末への問い合わせ（DSR）を送ってくるので、カーソル位置を答えておく
        std::thread::sleep(std::time::Duration::from_millis(1500));
        writer.write_all(b"\x1b[1;1R").ok();
        writer.write_all(input.as_bytes()).expect("write");
        writer.flush().ok();
        let mut out = Vec::new();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while std::time::Instant::now() < deadline {
            if let Ok(chunk) = rx.recv_timeout(std::time::Duration::from_millis(200)) {
                out.extend(chunk);
            }
            if matches!(child.try_wait(), Ok(Some(_))) {
                break;
            }
        }
        let _ = child.kill();
        String::from_utf8_lossy(&out).into_owned()
    }

    #[cfg(windows)]
    #[test]
    #[ignore]
    fn cmd_emits_shell_integration_sequences() {
        let out = run_shell("cmd.exe", "cd /d C:\\Windows\r\nexit\r\n");
        assert!(out.contains("\x1b]9;9;C:\\Windows"), "cwd not reported: {out:?}");
        assert!(out.contains("\x1b]133;A"), "prompt start not reported: {out:?}");
        assert!(out.contains("\x1b]133;B"), "prompt end not reported: {out:?}");
    }

    #[cfg(windows)]
    #[test]
    #[ignore]
    fn powershell_reports_exit_code() {
        let shell = powershell();
        eprintln!("testing shell integration with {shell}");
        let out = run_shell(shell, "cmd /c exit 3\rSet-Location C:\\Windows\rexit\r");
        assert!(out.contains("\x1b]133;D;3"), "exit code not reported: {out:?}");
        assert!(out.contains("\x1b]9;9;C:\\Windows"), "cwd not reported: {out:?}");
    }

    /// ConPTY が win32-input-mode を求め（CSI ? 9001 h）、その形で送ったキーを受け付けること。
    /// 端末は src/services/win32Input.ts でキーをこの形にして送る。
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn conpty_asks_for_and_takes_win32_input() {
        // 1 文字を押下と離した分の 2 つの列にする（Vk;Sc;Uc;Kd;Cs;Rc）。英小文字と数字と空白と Enter だけ
        fn key(c: char) -> String {
            let (vk, sc) = match c {
                '\r' => (13, 0x1c),
                ' ' => (32, 0x39),
                'a'..='z' => (c.to_ascii_uppercase() as u32, 0),
                '0'..='9' => (c as u32, 0),
                _ => unreachable!(),
            };
            let uc = c as u32;
            format!("\x1b[{vk};{sc};{uc};1;0;1_\x1b[{vk};{sc};{uc};0;0;1_")
        }
        let typed: String = "echo w32ok\rexit\r".chars().map(key).collect();
        let out = run_shell("cmd.exe", &typed);
        assert!(out.contains("\x1b[?9001h"), "win32-input-mode not asked for: {out:?}");
        assert!(out.contains("w32ok"), "keys sent as win32 input not taken: {out:?}");
    }

    /// 利用者が定義した prompt から見える `$?` が、直前のコマンドの結果のままであること
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn powershell_prompt_still_sees_the_last_status() {
        let shell = powershell();
        let out = run_shell(
            shell,
            "$global:__elecxtermPrompt = { \"<ok=$?>\" }\rcmd /c exit 3\rcmd /c exit 0\rexit\r",
        );
        assert!(out.contains("<ok=False>"), "failure hidden from the prompt: {out:?}");
        assert!(out.contains("\x1b]133;D;3"), "exit code not reported: {out:?}");
        assert!(out.contains("<ok=True>"), "success hidden from the prompt: {out:?}");
    }

    /// 出力を受け取った量を数えながら、cmd の PTY を 1 つ作る
    #[cfg(windows)]
    fn counting_pty(manager: &PtyManager, id: &str) -> Arc<std::sync::atomic::AtomicUsize> {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let received = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&received);
        let channel = Channel::new(move |body| {
            if let InvokeResponseBody::Raw(bytes) = body {
                counter.fetch_add(bytes.len(), Ordering::SeqCst);
            }
            Ok(())
        });
        create_cmd(manager, id, channel, |_| {}).expect("create");
        received
    }

    #[cfg(windows)]
    fn create_cmd(
        manager: &PtyManager,
        id: &str,
        channel: Channel<InvokeResponseBody>,
        on_exit: impl FnOnce(Option<u32>) + Send + 'static,
    ) -> Result<String, PtyError> {
        tauri::async_runtime::block_on(manager.create_pty(cmd_options(id), channel, on_exit))
    }

    #[cfg(windows)]
    fn cmd_options(id: &str) -> PtyCreateOptions {
        PtyCreateOptions {
            id: id.into(),
            cwd: None,
            shell: Some("cmd.exe".into()),
            rows: Some(30),
            cols: Some(120),
        }
    }

    /// 受け手が処理しきれない間は出力を溜め込まず、処理が進めば続きが流れること
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn a_flood_waits_for_the_frontend() {
        use crate::flow_control::HIGH_WATER;
        use std::sync::atomic::Ordering;
        use std::time::Duration;
        let manager = PtyManager::new();
        let received = counting_pty(&manager, "flood");
        std::thread::sleep(Duration::from_millis(800));
        let run = |command: &str| {
            tauri::async_runtime::block_on(manager.write_to_pty("flood", command.as_bytes().to_vec())).unwrap()
        };
        run("\x1b[1;1R");
        run("for /l %i in (1,1,60000) do @echo %i aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\r");
        // 増えなくなるまで待つ
        let settle = || {
            let mut last = 0;
            for _ in 0..100 {
                std::thread::sleep(Duration::from_millis(300));
                let now = received.load(Ordering::SeqCst);
                if now == last && now > 100_000 {
                    break;
                }
                last = now;
            }
            last
        };
        let held = settle();
        assert!(held < HIGH_WATER + 2 * READ_BUFFER_SIZE, "{held} bytes were sent without waiting");
        manager.acknowledge("flood", held);
        assert!(settle() > held, "output did not resume");
        // 待っている読み取りスレッドがあっても、破棄が終わること
        tauri::async_runtime::block_on(manager.destroy_pty("flood")).unwrap();
    }

    /// ページを読み直したら、前のページのシェルが 1 つも残らないこと
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn a_reload_leaves_no_shell_behind() {
        let manager = PtyManager::new();
        counting_pty(&manager, "a");
        counting_pty(&manager, "a_r1");
        assert_eq!(manager.instances.len(), 2);
        manager.destroy_all();
        assert_eq!(manager.instances.len(), 0);
    }

    /// 起動の途中でページが読み直されたら、そのシェルも残さないこと
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn a_reload_while_starting_leaves_no_shell_behind() {
        let manager = PtyManager::new();
        let mut creating = std::pin::pin!(manager.create_pty(cmd_options("p"), Channel::new(|_| Ok(())), |_| {}));
        // シェルの起動を頼んで待ち始めるところまで進めてから、読み直しを起こす
        let mut context = std::task::Context::from_waker(std::task::Waker::noop());
        assert!(creating.as_mut().poll(&mut context).is_pending());
        manager.destroy_all();
        let result = tauri::async_runtime::block_on(creating);
        assert_eq!(manager.instances.len(), 0, "a shell of the old page was kept");
        assert!(result.is_err());
    }

    /// 同じ ID で同時に作られても、置き換えられた方は片付けられ、待っている読み取りも残らないこと
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn a_replaced_shell_is_shut_down() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let manager = Arc::new(PtyManager::new());
        let exits = Arc::new(AtomicUsize::new(0));
        let threads: Vec<_> = (0..2)
            .map(|_| {
                let (manager, exits) = (Arc::clone(&manager), Arc::clone(&exits));
                std::thread::spawn(move || {
                    let on_exit = move |_| {
                        exits.fetch_add(1, Ordering::SeqCst);
                    };
                    create_cmd(&manager, "same", Channel::new(|_| Ok(())), on_exit).is_ok()
                })
            })
            .collect();
        threads.into_iter().for_each(|t| drop(t.join()));
        std::thread::sleep(std::time::Duration::from_millis(1500));
        assert_eq!(manager.instances.len(), 1);
        assert_eq!(exits.load(Ordering::SeqCst), 1, "the replaced shell is still running");
    }

    /// コマンドレットの失敗を、前に実行した外部コマンドの終了コードで報告しないこと
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn powershell_does_not_report_a_stale_exit_code() {
        for shell in ["powershell.exe", powershell()] {
            let out = run_shell(shell, "cmd /c exit 3\rGet-Item C:\\no-such-file\rcmd /c exit 4\rcmd /c exit 4\rexit\r");
            assert_eq!(exit_codes(&out), ["0", "3", "1", "4", "4"], "{shell}: {out:?}");
        }
    }

    /// 出力に含まれる終了コードの通知（OSC 133;D）を順に取り出す
    #[cfg(windows)]
    fn exit_codes(out: &str) -> Vec<&str> {
        out.split("\x1b]133;D;").skip(1).map(|rest| rest.split('\x1b').next().unwrap_or_default()).collect()
    }

    /// プロファイルで Set-StrictMode を有効にしていても、未定義の変数や無いプロパティで失敗しないこと
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn powershell_integration_works_in_strict_mode() {
        for shell in ["powershell.exe", powershell()] {
            // プロファイルの代わり: 厳格にし、エラーも 1 つ残しておく
            let profile = "Set-StrictMode -Version Latest\nWrite-Error 'from the profile' -ErrorAction SilentlyContinue\n";
            let script = encode_script(&format!("{profile}{PWSH_INTEGRATION_SCRIPT}"));
            let mut command = CommandBuilder::new(shell);
            command.args(["-NoLogo", "-NoProfile", "-NoExit", "-EncodedCommand", script.as_str()]);
            let out = run_command(
                command,
                "Get-Item C:\\no-such-file\rGet-Item C:\\no-such-file -ErrorAction Stop\rcmd /c exit 3\r\"strict=$(@($Error | ? { $_ -is [Management.Automation.ErrorRecord] -and $_.FullyQualifiedErrorId -match 'Undefined|Strict' }).Count)\"\rexit\r",
            );
            assert_eq!(exit_codes(&out), ["0", "1", "1", "3", "0"], "{shell}: {out:?}");
            assert!(out.contains("strict=0"), "{shell}: the prompt left errors: {out:?}");
        }
    }

    /// どの経路で手放されても、待っている読み取りスレッドとシェルを残さないこと
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn dropping_the_manager_releases_a_waiting_reader() {
        use std::time::Duration;
        let manager = PtyManager::new();
        let held = Arc::new(());
        let reader_alive = Arc::downgrade(&held);
        let channel = Channel::new(move |_| {
            let _ = &held;
            Ok(())
        });
        create_cmd(&manager, "p", channel, |_| {}).expect("create");
        let input = "\x1b[1;1Rfor /l %i in (1,1,60000) do @echo %i aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\r";
        std::thread::sleep(Duration::from_millis(800));
        tauri::async_runtime::block_on(manager.write_to_pty("p", input.into())).unwrap();
        // 誰も受け取りを知らせないので、読み取りはやがて待ちに入る
        let flow = Arc::clone(&manager.instances.get("p").unwrap().flow);
        for _ in 0..100 {
            if flow.is_waiting() {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(flow.is_waiting(), "the reader never had to wait; the test proves nothing");
        drop(manager);
        for _ in 0..30 {
            if reader_alive.strong_count() == 0 {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        panic!("the reader is still waiting");
    }

    /// 同時に作っても、上限を超えて起動しないこと
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn shells_that_are_starting_count_toward_the_limit() {
        let manager = PtyManager::with_limit(1);
        let mut context = std::task::Context::from_waker(std::task::Waker::noop());
        let mut first = std::pin::pin!(manager.create_pty(cmd_options("a"), Channel::new(|_| Ok(())), |_| {}));
        assert!(first.as_mut().poll(&mut context).is_pending());
        let second = create_cmd(&manager, "b", Channel::new(|_| Ok(())), |_| {});
        assert!(matches!(second, Err(PtyError::TooManyInstances(1))), "{second:?}");
        // 起動に失敗したり終えたりした分は、数えたままにしない
        assert!(tauri::async_runtime::block_on(first).is_ok());
        tauri::async_runtime::block_on(manager.destroy_pty("a")).unwrap();
        let broken = PtyCreateOptions { shell: Some("no-such-shell.exe".into()), ..cmd_options("c") };
        assert!(tauri::async_runtime::block_on(manager.create_pty(broken, Channel::new(|_| Ok(())), |_| {})).is_err());
        assert!(create_cmd(&manager, "d", Channel::new(|_| Ok(())), |_| {}).is_ok());
        tauri::async_runtime::block_on(manager.destroy_pty("d")).unwrap();
    }

    #[cfg(windows)]
    fn powershell() -> &'static str {
        // pwsh (PowerShell 7) が無ければ、アプリと同じく Windows PowerShell で確かめる
        if std::process::Command::new("pwsh.exe").arg("-v").output().is_ok() {
            "pwsh.exe"
        } else {
            "powershell.exe"
        }
    }

    #[test]
    fn shell_name_matching() {
        assert!(is_shell("pwsh.exe", "pwsh"));
        assert!(is_shell("C:\\Windows\\System32\\cmd.exe", "cmd"));
        assert!(is_shell("PowerShell.EXE", "powershell"));
        assert!(!is_shell("pwsh-preview.exe", "pwsh"));
    }
}
