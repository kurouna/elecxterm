/**
 * 開発専用: Tauri の外（通常のブラウザで `npm run dev`）でも UI を動かせるよう、
 * IPC をモックして簡易的な疑似シェルを提供する。本番ビルドには含まれない
 * （main.tsx で import.meta.env.DEV かつ Tauri 外のときだけ動的 import する）。
 */
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import type { Channel } from "@tauri-apps/api/core";

/** デモシナリオ（?demo=...）が設定していれば、その台本とホームディレクトリを使う */
const DEMO = (window as unknown as {
  __ELECXTERM_DEMO__?: { scripts: Record<string, { initial: string; later?: { delay: number; text: string }[] }>; home: string };
}).__ELECXTERM_DEMO__;
const HOME = DEMO?.home ?? "C:\\Users\\demo";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface FakeShell {
  id: string;
  shell: string;
  cwd: string;
  line: string;
  channel: Channel<ArrayBuffer>;
  timer: number | null;
  /** 破棄された（もう何も送らない） */
  closed: boolean;
  lastExit: number;
  /** Channel に送った数（次の番号） */
  sent: number;
  /** 送ったバイト数と、フロントが処理し終えたと知らせてきたバイト数（流量制御） */
  bytes: number;
  acked: number;
}

const shells = new Map<string, FakeShell>();
const store = new Map<string, unknown>(Object.entries(readStore()));

function readStore(): Record<string, unknown> {
  try {
    return JSON.parse(localStorage.getItem("elecxterm-mock-store") ?? "{}") ?? {};
  } catch {
    return {};
  }
}

function send(sh: FakeShell, text: string) {
  deliver(sh, encoder.encode(text).buffer as ArrayBuffer);
}

/**
 * 本物の Tauri と同じく、Channel の番号付きの経路で渡す。ハンドラが例外を投げると
 * そこで順番が止まり、以後の出力が届かなくなるところまで実機と同じになる。
 */
function deliver(sh: FakeShell, message: ArrayBuffer) {
  if (sh.closed) return;
  const internals = (window as unknown as {
    __TAURI_INTERNALS__: { runCallback: (id: number, data: unknown) => void };
  }).__TAURI_INTERNALS__;
  sh.bytes += message.byteLength;
  internals.runCallback(sh.channel.id, { index: sh.sent++, message });
}

function isPwsh(sh: FakeShell) {
  return /pwsh|powershell/i.test(sh.shell);
}

function prompt(sh: FakeShell) {
  // 実機のシェル統合と同じく OSC 133（コマンド境界）と OSC 9;9（cwd）を送る
  const ST = "\x1b\\";
  const marks = `\x1b]133;D;${sh.lastExit}${ST}\x1b]133;A${ST}\x1b]9;9;${sh.cwd}${ST}`;
  const text = isPwsh(sh) ? `\x1b[32mPS\x1b[0m ${sh.cwd}> ` : `${sh.cwd}>`;
  send(sh, `${marks}${text}\x1b]133;B${ST}`);
  sh.lastExit = 0;
}

function resolvePath(cwd: string, target: string): string {
  if (/^[A-Za-z]:/.test(target)) return target;
  if (target === "~") return HOME;
  const parts = cwd.split("\\");
  for (const seg of target.split(/[\\/]/)) {
    if (seg === "..") {
      if (parts.length > 1) parts.pop();
    } else if (seg && seg !== ".") parts.push(seg);
  }
  return parts.join("\\");
}

function run(sh: FakeShell, input: string) {
  const [cmd, ...args] = input.trim().split(/\s+/);
  const arg = args.join(" ");
  switch ((cmd ?? "").toLowerCase()) {
    case "":
      break;
    case "cd":
      if (arg) sh.cwd = resolvePath(sh.cwd, arg);
      else send(sh, `${sh.cwd}\r\n`);
      break;
    case "dir":
    case "ls":
      send(
        sh,
        [
          ` Directory of ${sh.cwd}`,
          "",
          "2026/10/01  09:12    <DIR>          \x1b[34msrc\x1b[0m",
          "2026/10/01  09:12    <DIR>          \x1b[34mdocs\x1b[0m",
          "2026/10/02  18:40             1,204 package.json",
          "2026/10/03  08:03             3,912 README.md",
          "               2 File(s)          5,116 bytes",
          "",
        ].join("\r\n") + "\r\n"
      );
      break;
    case "echo":
      send(sh, `${arg}\r\n`);
      break;
    case "cls":
    case "clear":
      send(sh, "\x1b[2J\x1b[3J\x1b[H");
      break;
    case "sleep": {
      // 長時間コマンドの模擬（完了通知の確認用）
      const seconds = Number(arg) || 5;
      sh.timer = window.setTimeout(() => {
        sh.timer = null;
        send(sh, `slept ${seconds}s\r\n`);
        prompt(sh);
      }, seconds * 1000);
      return;
    }
    case "fail":
      sh.lastExit = Number(arg) || 1;
      send(sh, `failing with exit code ${sh.lastExit}\r\n`);
      break;
    case "bell":
      send(sh, "\x07");
      break;
    case "flood": {
      // 大量出力の模擬: N MB（既定 60）を一気に流し、xterm の処理待ちの上限（50 MB）を超えさせる
      const bytes = (Number(arg) || 60) * 1024 * 1024;
      const chunk = encoder.encode("y\r\n".repeat(21_845)).buffer as ArrayBuffer;
      for (let sent = 0; sent < bytes; sent += chunk.byteLength) deliver(sh, chunk);
      break;
    }
    case "colors":
      for (let i = 0; i < 8; i++) send(sh, `\x1b[3${i}m██ color ${i}  \x1b[9${i}m██ bright ${i}\x1b[0m\r\n`);
      break;
    case "ping": {
      const host = arg || "localhost";
      send(sh, `\x1b]0;${sh.shell === "cmd.exe" ? "C:\\WINDOWS\\system32\\cmd.exe - " : ""}ping ${host}\x07`);
      send(sh, `\r\nPinging ${host} [127.0.0.1] with 32 bytes of data:\r\n`);
      let n = 0;
      sh.timer = window.setInterval(() => {
        n += 1;
        send(sh, `Reply from 127.0.0.1: bytes=32 time<1ms TTL=128 (#${n})\r\n`);
        if (n >= 30) {
          window.clearInterval(sh.timer!);
          sh.timer = null;
          send(sh, `\x1b]0;${sh.shell}\x07\r\n`);
          prompt(sh);
        }
      }, 700);
      return;
    }
    case "exit":
      emit(`pty-exit-${sh.id}`, { code: Number(arg) || 0 });
      shells.delete(sh.id);
      return;
    default:
      send(sh, `'${cmd}' is not recognized as an internal or external command (mock shell).\r\nTry: dir, cd, echo, ping, sleep N, fail N, colors, bell, flood N, cls, exit\r\n`);
  }
  send(sh, "\r\n");
  prompt(sh);
}

/**
 * 実機の ConPTY と同じく、win32-input-mode の列（`CSI Vk;Sc;Uc;Kd;Cs;Rc _`）を文字に戻す。
 * 押下（Kd=1）の文字（Uc）だけを取り、離したキーと文字を持たないキーは捨てる。
 */
function fromWin32Input(data: string): string {
  return data.replace(/\x1b\[(\d+);(\d+);(\d+);([01]);(\d+);(\d+)_/g, (_m, _vk, _sc, uc, kd) =>
    kd === "1" && uc !== "0" ? String.fromCharCode(Number(uc)) : ""
  );
}

function onInput(sh: FakeShell, raw: string) {
  inputLog.push({ id: sh.id, data: raw });
  const data = fromWin32Input(raw);
  for (const ch of data) {
    if (sh.timer !== null) {
      if (ch === "\x03") {
        window.clearInterval(sh.timer);
        sh.timer = null;
        send(sh, `^C\x1b]0;${sh.shell}\x07\r\n`);
        prompt(sh);
      }
      continue;
    }
    if (ch === "\r") {
      send(sh, "\r\n");
      const line = sh.line;
      sh.line = "";
      run(sh, line);
    } else if (ch === "\x7f" || ch === "\b") {
      if (sh.line) {
        sh.line = sh.line.slice(0, -1);
        send(sh, "\b \b");
      }
    } else if (ch === "\x03") {
      sh.line = "";
      send(sh, "^C\r\n");
      prompt(sh);
    } else if (ch >= " ") {
      sh.line += ch;
      send(sh, ch);
    }
  }
}

/** e2e テスト（e2e/*.spec.ts）から PTY の生成・破棄を検証するための記録 */
const ipcLog: { cmd: string; id?: string; shell?: string; size?: string }[] = [];
/** PTY へ書き込まれた入力（win32-input-mode の列もそのまま） */
const inputLog: { id: string; data: string }[] = [];
/** ウィンドウを閉じる・URL を開くといった、アプリの外への操作 */
const appLog: { cmd: string; url?: string; title?: string }[] = [];

/** ウィンドウの見た目（素材・テーマ）を変える呼び出し */
const windowLog: string[] = [];

/** テストが変えられる、本物の Tauri でも起こる遅れ */
const delays = {
  /** シェルの起動に掛かる時間。その間にペインの大きさが変わったり、閉じられたりする */
  start: 50,
  /** 次に保存するときだけ、この項目の書き込みを遅らせる */
  store: null as { key: string; ms: number } | null,
  /** 次のシェルの起動を失敗させる */
  failStart: false,
};
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 本物と同じく、起動が終わって初めて ID で操作できるようになる（それまでの破棄は空振りする） */
async function started(sh: FakeShell): Promise<string> {
  await wait(delays.start);
  shells.set(sh.id, sh);
  return sh.shell;
}

export function installTauriMock() {
  (window as unknown as { __ELECXTERM_MOCK__: unknown }).__ELECXTERM_MOCK__ = {
    /** 生きている（破棄されていない）PTY の ID */
    livePtys: () => [...shells.keys()],
    /** PTY に関わる IPC 呼び出しの履歴 */
    log: ipcLog,
    inputs: inputLog,
    appLog,
    windowLog,
    delays,
    /** シェルの出力として任意の文字列を流す */
    raw: (id: string, text: string) => send(shells.get(id)!, text),
    /** PTY が送ったバイト数と、処理済みと知らされたバイト数 */
    flow: (id: string) => ({ bytes: shells.get(id)!.bytes, acked: shells.get(id)!.acked }),
    /** Tauri のイベント（ファイルのドロップなど）を起こす */
    emit,
  };
  mockWindows("main");
  mockIPC(
    (cmd, rawArgs) => {
      const args = (rawArgs ?? {}) as Record<string, any>;
      switch (cmd) {
        case "create_pty": {
          const { id, cwd, shell, rows, cols } = args.options;
          const sh: FakeShell = {
            id,
            shell: shell ?? "cmd.exe",
            cwd: cwd || HOME,
            line: "",
            channel: args.onData,
            timer: null,
            closed: false,
            lastExit: 0,
            sent: 0,
            bytes: 0,
            acked: 0,
          };
          ipcLog.push({ cmd, id, shell: sh.shell, size: `${cols}x${rows}` });
          if (delays.failStart) {
            delays.failStart = false;
            return wait(delays.start).then(() => {
              throw new Error("Failed to start shell: not found (mock)");
            });
          }
          // デモシナリオ（src/dev/demo.ts）では、ペインごとの台本を流す
          const script = DEMO?.scripts[id];
          if (script) {
            setTimeout(() => send(sh, script.initial), 40);
            script.later?.forEach(({ delay, text }) => setTimeout(() => send(sh, text), delay));
            return started(sh);
          }
          setTimeout(() => {
            // ConPTY は起動時に win32-input-mode を求める
            send(sh, "\x1b[?9001h");
            send(
              sh,
              isPwsh(sh)
                ? "PowerShell 7.5.0 (mock)\r\n\r\n"
                : "Microsoft Windows [Version 10.0.26200] (mock shell)\r\n(c) Microsoft Corporation. All rights reserved.\r\n\r\n"
            );
            prompt(sh);
            // 本物と同じく、最初の出力は起動の完了より先に届くことがある
          }, Math.max(0, delays.start - 10));
          return started(sh);
        }
        case "write_pty": {
          const sh = shells.get(args.id);
          if (!sh) throw new Error(`PTY not found: ${args.id}`);
          onInput(sh, decoder.decode(new Uint8Array(args.data)));
          return null;
        }
        case "destroy_pty": {
          ipcLog.push({ cmd, id: args.id });
          const sh = shells.get(args.id);
          if (!sh) return null;
          if (sh.timer !== null) window.clearInterval(sh.timer);
          sh.closed = true;
          shells.delete(args.id);
          return null;
        }
        case "resize_pty": {
          const { id, rows, cols } = args.options;
          if (!shells.has(id)) throw new Error(`PTY not found: ${id}`);
          ipcLog.push({ cmd, id, size: `${cols}x${rows}` });
          return null;
        }
        case "ack_pty": {
          const sh = shells.get(args.id);
          if (sh) sh.acked += args.bytes;
          return null;
        }
        case "get_windows_build":
          return 26200;
        case "get_default_cwd":
          return HOME;
        case "plugin:store|load":
          return 1;
        case "plugin:store|get":
          return [store.get(args.key) ?? null, store.has(args.key)];
        case "plugin:store|set":
          // 本物の Tauri は、undefined の引数（JSON で消える）をエラーにする
          if (args.value === undefined) {
            throw new Error("invalid args `value` for command `set`: command set missing required key value");
          }
          if (delays.store?.key === args.key) {
            const { ms } = delays.store!;
            delays.store = null;
            return wait(ms).then(() => void store.set(args.key, args.value));
          }
          store.set(args.key, args.value);
          return null;
        case "plugin:store|save":
          localStorage.setItem("elecxterm-mock-store", JSON.stringify(Object.fromEntries(store)));
          return null;
        case "plugin:window|close":
          void emit("tauri://close-requested");
          return null;
        case "plugin:window|destroy":
          appLog.push({ cmd });
          return null;
        case "plugin:window|is_maximized":
          return false;
        case "plugin:window|clear_effects":
        case "plugin:window|set_theme":
          windowLog.push(cmd);
          return null;
        case "plugin:window|set_effects":
          // Mica の代わりに壁紙っぽいグラデーションを敷いて、半透明部分を確認できるようにする
          document.documentElement.style.background = args.value
            ? "linear-gradient(135deg, #1d4350 0%, #a43931 55%, #e0a96d 100%)"
            : "";
          return null;
        case "plugin:notification|is_permission_granted":
          return true;
        case "plugin:window|start_dragging":
          console.info("[mock] start_dragging");
          return null;
        case "plugin:window|request_user_attention":
          appLog.push({ cmd });
          return null;
        case "plugin:opener|open_url":
          appLog.push({ cmd, url: args.url });
          window.open(args.url, "_blank");
          return null;
        default:
          // ウィンドウ操作などは何もしない
          return null;
      }
    },
    { shouldMockEvents: true }
  );
  console.info("[elecxterm] Running outside Tauri — IPC is mocked with a fake shell.");
}
