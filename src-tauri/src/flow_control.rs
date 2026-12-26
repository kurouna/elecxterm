use parking_lot::{Condvar, Mutex};

/// フロントがまだ処理していない出力がこれを超えたら、シェルの出力を読むのを止める。
/// ConPTY 側のパイプが詰まるので、シェルの書き込みも自然に待たされる。
pub const HIGH_WATER: usize = 2 * 1024 * 1024;
/// 未処理がここまで減ったら読むのを再開する
pub const LOW_WATER: usize = 512 * 1024;

/// PTY 1 つ分の流量制御。読み取りスレッドが送った量と、フロントが処理し終えた量の差を数える。
/// xterm は処理待ちが 50 MB を超えた出力を捨てるので、そこまで溜めないようにする。
#[derive(Default)]
pub struct FlowControl {
    state: Mutex<State>,
    changed: Condvar,
}

#[derive(Default)]
struct State {
    pending: usize,
    closed: bool,
}

impl FlowControl {
    /// 送った量を足し、溜まりすぎていれば減るまで待つ
    pub fn sent(&self, bytes: usize) {
        let mut state = self.state.lock();
        state.pending += bytes;
        if state.pending > HIGH_WATER {
            while state.pending > LOW_WATER && !state.closed {
                self.changed.wait(&mut state);
            }
        }
    }

    /// フロントが処理し終えた量を引く
    pub fn acknowledged(&self, bytes: usize) {
        let mut state = self.state.lock();
        state.pending = state.pending.saturating_sub(bytes);
        self.changed.notify_all();
    }

    /// 送る側が、減るのを待っているはずの量まで溜まっているか
    #[cfg(test)]
    pub fn is_waiting(&self) -> bool {
        let state = self.state.lock();
        state.pending > HIGH_WATER && !state.closed
    }

    /// PTY を破棄する。以後は待たせない（読み手が止まると ClosePseudoConsole が終わらない）
    pub fn close(&self) {
        self.state.lock().closed = true;
        self.changed.notify_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    /// 別スレッドで上限を超える量を送り、待たされているかを見られるようにする
    fn overflow(flow: &Arc<FlowControl>) -> (Arc<AtomicBool>, std::thread::JoinHandle<()>) {
        let done = Arc::new(AtomicBool::new(false));
        let (flow, flag) = (Arc::clone(flow), Arc::clone(&done));
        let thread = std::thread::spawn(move || {
            flow.sent(HIGH_WATER + 1);
            flag.store(true, Ordering::SeqCst);
        });
        std::thread::sleep(Duration::from_millis(80));
        (done, thread)
    }

    #[test]
    fn waits_until_the_backlog_drains() {
        let flow = Arc::new(FlowControl::default());
        flow.sent(HIGH_WATER / 2);
        flow.acknowledged(HIGH_WATER / 2);
        let (done, thread) = overflow(&flow);
        assert!(!done.load(Ordering::SeqCst), "did not wait above the high-water mark");
        flow.acknowledged(1024);
        std::thread::sleep(Duration::from_millis(50));
        assert!(!done.load(Ordering::SeqCst), "resumed above the low-water mark");
        flow.acknowledged(HIGH_WATER - LOW_WATER);
        thread.join().unwrap();
    }

    #[test]
    fn closing_releases_the_reader_for_good() {
        let flow = Arc::new(FlowControl::default());
        let (done, thread) = overflow(&flow);
        assert!(!done.load(Ordering::SeqCst), "did not wait above the high-water mark");
        flow.close();
        thread.join().unwrap();
        flow.sent(HIGH_WATER * 2);
    }
}
