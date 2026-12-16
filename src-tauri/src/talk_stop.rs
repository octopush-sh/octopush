//! Stop always ends a Talk turn (#1681).
//!
//! Stop raises the turn's cancel flag, and the turn ends at the next point
//! that looks at it: the top of a round, a provider request, a running tool,
//! a card it waits on. A turn blocked anywhere else (a wait nobody made
//! cancellable, a lock another task holds, work done on the runtime's own
//! thread) never got there: Stop did nothing, the composer stayed locked,
//! and only quitting the app ended it. The backstop ends it anyway, in two
//! steps after Stop:
//!
//! 1. [`Grace::stop`] later, a turn still running is **aborted** (its
//!    `AbortHandle`). It stops at its next await and ends there as a stop
//!    between rounds ends it: the stopped note, its checkpoint, the thread
//!    released, then `done`. Every row its earlier rounds wrote stays; the
//!    round it was in leaves what it had already saved. The cards the turn
//!    may have raised since Stop are denied as soon as the watch finds it
//!    still running, and again right before the abort; then, when it waits
//!    on the shared shell, the shell is interrupted.
//!    A turn that is **winding down** on its own ([`Backstop::set_winding`]:
//!    a command exiting after Ctrl-C, a fan-out whose sub-agents are
//!    stopping) is given up to [`Grace::winding`] from Stop first, so the
//!    rows it finishes land as after any stop; the watch says so once
//!    ([`Backstop::on_wait`]). The first denial lets a card raised in the
//!    race just after Stop (a sub-agent's) end its wait at once; a turn
//!    that isn't winding then has [`AFTER_DENIAL`] to end on its own.
//! 2. [`Grace::abort`] after that, a turn still running is blocked outside
//!    any await, where no abort lands. It is **ended from outside**: the
//!    thread is released and `done` sent, so the composer unlocks and the
//!    next message can start, then the stopped note is written.
//!
//! Each ending happens once, whoever gets there first: the release with
//! `done` ([`Backstop::finish`]), and the stopped note ([`Backstop::claim_note`]).
//!
//! A turn ended from outside may still run until its next await (#1684).
//! From then on it writes nothing: its rows are dropped ([`ended_here`],
//! which the engine's row writers ask), its after-turn checkpoint isn't
//! taken, and until its code is done ([`Backstop::settle`]) it counts as
//! unwinding ([`Backstop::unwinding`]), which a rewind or a cut of the
//! conversation waits for.
//! The turn also says which phase it is in ([`Backstop::enter`]): each
//! phase's time is logged (at debug, a warning past [`SLOW_PHASE`]), and a
//! turn Stop has to abort names the phase it was stuck in.

use crate::chat_engine::TurnUsage;
use futures_util::future::{AbortHandle, AbortRegistration};
use parking_lot::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// A phase that took longer than this is logged as a warning.
pub const SLOW_PHASE: Duration = Duration::from_secs(30);

/// After the watch denies the cards, how long a turn that isn't winding
/// down has to end on its own before the abort: a denied card may be what
/// it waited on, and it then ends as any stop does, not aborted.
pub const AFTER_DENIAL: Duration = Duration::from_millis(500);

/// How long Stop waits for a turn to end on its own before each step.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Grace {
    /// From Stop to the abort.
    pub stop: Duration,
    /// From the abort to the ending from outside; also how long a turn
    /// that just finished winding down has to end before the abort.
    pub abort: Duration,
    /// From Stop, the longest a turn winding down on its own is waited for
    /// before the abort.
    pub winding: Duration,
}

impl Default for Grace {
    /// 3 s, then [`AFTER_DENIAL`] and 1 s: inside the 5 s after which the
    /// composer unlocks itself (`chatStore`'s `STOP_FALLBACK_MS`). A turn winding down gets
    /// up to 20 s, which the watch announces so the composer waits too.
    fn default() -> Self {
        Grace { stop: Duration::from_secs(3), abort: Duration::from_secs(1), winding: Duration::from_secs(20) }
    }
}

/// What a turn winding down after Stop waits for ([`Backstop::set_winding`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Winding {
    /// A command in the shared shell, exiting after Ctrl-C.
    Command,
    /// A fan-out's sub-agents, stopping.
    SubAgents,
}

type Once = Box<dyn FnOnce() + Send>;
type Note = Box<dyn FnOnce(&TurnUsage) + Send>;
type Wait = Box<dyn FnOnce(Winding, Duration) + Send>;

/// One running turn's (or sub-agent continuation's) way to be ended,
/// shared by the turn and Stop's watch.
pub struct Backstop {
    thread_id: String,
    abort: AbortHandle,
    /// A watch is already on it: a second Stop starts no other.
    watched: AtomicBool,
    /// The turn's end (the thread released, `done` sent) has happened.
    ended: AtomicBool,
    /// That end came from outside (step 2), while the turn's code still ran.
    outside: AtomicBool,
    /// The turn's code is done: its future returned or was dropped.
    settled: AtomicBool,
    /// The stopped note is written, or being written.
    noted: AtomicBool,
    /// The turn waits on its conversation's shared shell, which an abort
    /// interrupts as Stop does.
    in_shell: AtomicBool,
    /// What the turn waits for while it winds down on its own, if anything.
    winding: Mutex<Option<Winding>>,
    /// Says the watch is waiting for a turn winding down (once).
    wait: Mutex<Option<Wait>>,
    /// The phase the turn is in, and since when.
    phase: Mutex<(String, Instant)>,
    /// What the turn has spent so far, for a note written from outside.
    usage: Mutex<TurnUsage>,
    /// Releases the turn's claim on its thread (set as it begins).
    release: Mutex<Option<Once>>,
    /// Sends the turn's `done`.
    done: Mutex<Option<Once>>,
    /// Writes the stopped note, given what the turn spent.
    note: Mutex<Option<Note>>,
}

impl Backstop {
    /// A turn's backstop on `thread_id`, and the registration its future
    /// runs under (`Abortable::new(turn, registration)`).
    pub fn new(thread_id: &str) -> (Arc<Self>, AbortRegistration) {
        let (abort, registration) = AbortHandle::new_pair();
        let backstop = Backstop {
            thread_id: thread_id.to_string(),
            abort,
            watched: AtomicBool::new(false),
            ended: AtomicBool::new(false),
            outside: AtomicBool::new(false),
            settled: AtomicBool::new(false),
            noted: AtomicBool::new(false),
            in_shell: AtomicBool::new(false),
            winding: Mutex::new(None),
            wait: Mutex::new(None),
            phase: Mutex::new(("starting".to_string(), Instant::now())),
            usage: Mutex::new(TurnUsage::default()),
            release: Mutex::new(None),
            done: Mutex::new(None),
            note: Mutex::new(None),
        };
        (Arc::new(backstop), registration)
    }

    /// How the turn's claim on its thread is released.
    pub fn on_release(&self, release: impl FnOnce() + Send + 'static) {
        *self.release.lock() = Some(Box::new(release));
    }

    /// How the turn's `done` is sent.
    pub fn on_done(&self, done: impl FnOnce() + Send + 'static) {
        *self.done.lock() = Some(Box::new(done));
    }

    /// How the turn's stopped note is written.
    pub fn on_note(&self, note: impl FnOnce(&TurnUsage) + Send + 'static) {
        *self.note.lock() = Some(Box::new(note));
    }

    /// What the turn has spent so far.
    pub fn set_usage(&self, usage: TurnUsage) {
        *self.usage.lock() = usage;
    }

    /// The turn waits on (`true`) or is done with (`false`) its shared shell.
    pub fn set_in_shell(&self, waiting: bool) {
        self.in_shell.store(waiting, Ordering::Relaxed);
    }

    /// The turn is in a stretch that ends on its own soon after Stop
    /// (`Some`), until the rows it writes there are saved (`None`). Stop's
    /// watch waits for it up to [`Grace::winding`] before aborting.
    pub fn set_winding(&self, winding: Option<Winding>) {
        *self.winding.lock() = winding;
    }

    /// How the watch says it waits for a turn winding down: what for, and
    /// for how long at most.
    pub fn on_wait(&self, wait: impl FnOnce(Winding, Duration) + Send + 'static) {
        *self.wait.lock() = Some(Box::new(wait));
    }

    /// The turn moves to `phase`: the one it leaves is logged with its time.
    pub fn enter(&self, phase: impl Into<String>) {
        let left = std::mem::replace(&mut *self.phase.lock(), (phase.into(), Instant::now()));
        self.log_phase(&left.0, left.1.elapsed());
    }

    /// The phase the turn is in, and how long it has been there.
    pub fn phase(&self) -> (String, Duration) {
        let now = self.phase.lock();
        (now.0.clone(), now.1.elapsed())
    }

    fn log_phase(&self, phase: &str, took: Duration) {
        let took_ms = took.as_millis() as u64;
        if took >= SLOW_PHASE {
            tracing::warn!(thread_id = %self.thread_id, phase, took_ms, "Talk turn: a slow phase");
        } else {
            tracing::debug!(thread_id = %self.thread_id, phase, took_ms, "Talk turn phase");
        }
    }

    /// Whether the turn has ended (its thread released, `done` sent).
    pub fn ended(&self) -> bool {
        self.ended.load(Ordering::Acquire)
    }

    /// The conversation this turn runs on.
    pub fn thread_id(&self) -> &str {
        &self.thread_id
    }

    /// Whether Stop's backstop ended the turn from outside.
    pub fn ended_from_outside(&self) -> bool {
        self.outside.load(Ordering::Acquire)
    }

    /// The turn's code is done (its future returned or was dropped).
    pub fn settle(&self) {
        self.settled.store(true, Ordering::Release);
    }

    /// Ended from outside while its code may still run and write: a rewind
    /// or a cut of the conversation waits until it settles (#1684).
    pub fn unwinding(&self) -> bool {
        self.ended_from_outside() && !self.settled.load(Ordering::Acquire)
    }

    /// End the turn, once: its thread is released, then `done` is sent, so
    /// a view that reads the running threads when `done` lands never finds
    /// it listed. `false` when it had already ended.
    pub fn finish(&self) -> bool {
        self.end(false)
    }

    /// [`Self::finish`]; `outside` when Stop's backstop ends it while its
    /// code still runs, which is marked before the release so the release
    /// sees it.
    fn end(&self, outside: bool) -> bool {
        if self.ended.swap(true, Ordering::AcqRel) {
            return false;
        }
        if outside {
            self.outside.store(true, Ordering::Release);
        }
        let (phase, took) = self.phase();
        self.log_phase(&phase, took);
        if let Some(release) = self.release.lock().take() {
            release();
        }
        if let Some(done) = self.done.lock().take() {
            done();
        }
        true
    }

    /// Whether this caller writes the stopped note: `true` once, to the
    /// first that asks (the turn's own ending or the backstop's).
    pub fn claim_note(&self) -> bool {
        !self.noted.swap(true, Ordering::AcqRel)
    }

    /// Write the stopped note with what the turn spent, unless it is
    /// written already. May wait on the database: call it off the runtime.
    pub fn write_note(&self) {
        if !self.claim_note() {
            return;
        }
        let note = self.note.lock().take();
        if let Some(note) = note {
            let usage = *self.usage.lock();
            note(&usage);
        }
    }

    /// Stop was pressed: watch the turn on a plain thread (independent of
    /// the async runtime, which a blocked turn may be starving), aborting
    /// it and then ending it from outside if it doesn't end on its own
    /// within `grace`. `deny` denies the cards the turn raised since Stop:
    /// it runs once the turn is still running after [`Grace::stop`], and
    /// again right before the abort. `interrupt` interrupts the shared
    /// shell right before the abort, when the turn waits there. A turn
    /// already watched gets no second watch.
    pub fn watch(
        self: &Arc<Self>,
        grace: Grace,
        deny: impl Fn(&str) + Send + 'static,
        interrupt: impl FnOnce(&str) + Send + 'static,
    ) {
        if self.watched.swap(true, Ordering::AcqRel) || self.ended() {
            return;
        }
        let backstop = Arc::clone(self);
        let spawned = std::thread::Builder::new()
            .name("talk-stop-watch".into())
            .spawn(move || backstop.run_watch(grace, deny, interrupt));
        if let Err(e) = spawned {
            tracing::error!(error = %e, "could not watch a stopped Talk turn");
        }
    }

    fn run_watch(&self, grace: Grace, deny: impl Fn(&str), interrupt: impl FnOnce(&str)) {
        let stopped = Instant::now();
        if self.wait_for_end(grace.stop) {
            return;
        }
        // Still running: a card raised in the race just after Stop (a
        // sub-agent's, say) would hold a fan-out winding down until the
        // cap, and the abort would then drop its finished reports (#1685).
        deny(&self.thread_id);
        if self.wait_while_winding(stopped + grace.winding, grace.abort) {
            return;
        }
        let (phase, took) = self.phase();
        tracing::warn!(
            thread_id = %self.thread_id,
            phase,
            in_phase_ms = took.as_millis() as u64,
            "Stop: the Talk turn didn't end in time; aborting it"
        );
        // A card raised while it wound down is denied too: a wait the abort
        // doesn't reach at once (a sub-agent's task) never outlives it.
        deny(&self.thread_id);
        if self.in_shell.load(Ordering::Relaxed) {
            interrupt(&self.thread_id);
        }
        self.abort.abort();
        if self.wait_for_end(grace.abort) {
            return;
        }
        let (phase, took) = self.phase();
        tracing::warn!(
            thread_id = %self.thread_id,
            phase,
            in_phase_ms = took.as_millis() as u64,
            "Stop: the Talk turn is blocked outside an await; ending it from outside"
        );
        self.end(true);
        self.write_note();
    }

    /// While the turn winds down on its own, wait for it, until `until` at
    /// the latest, then `tail` more once it is no longer winding (the rows
    /// it finished are saved; its own ending is next). A turn that isn't
    /// winding gets [`AFTER_DENIAL`]: the card just denied may be what it
    /// waited on. Whether it ended.
    fn wait_while_winding(&self, until: Instant, tail: Duration) -> bool {
        let mut waited = false;
        loop {
            if self.ended() {
                return true;
            }
            let winding = *self.winding.lock();
            let left = until.saturating_duration_since(Instant::now());
            match winding {
                Some(why) if !left.is_zero() => {
                    if !waited {
                        waited = true;
                        tracing::info!(thread_id = %self.thread_id, ?why, left_ms = left.as_millis() as u64, "Stop: waiting for the Talk turn to wind down");
                        let wait = self.wait.lock().take();
                        if let Some(wait) = wait {
                            wait(why, left);
                        }
                    }
                    std::thread::sleep(Duration::from_millis(20).min(left));
                }
                Some(_) => return self.ended(),
                None if waited => return self.wait_for_end(tail),
                None => return self.wait_for_end(AFTER_DENIAL),
            }
        }
    }

    /// Whether the turn ends within `wait`, looking every 20 ms.
    fn wait_for_end(&self, wait: Duration) -> bool {
        let until = Instant::now() + wait;
        while Instant::now() < until {
            if self.ended() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20).min(until.saturating_duration_since(Instant::now())));
        }
        self.ended()
    }
}

tokio::task_local! {
    /// The backstop of the turn whose future runs here (`run_under`).
    static TURN: Arc<Backstop>;
}

/// Whether the code running now is a Talk turn's that Stop's backstop has
/// already ended (#1684): a turn ended from outside that came back from
/// where it was blocked. Its writes are dropped: the conversation, the
/// next turn's rows included, has moved on without it. `false` outside a
/// turn (a note written from outside, a blocking thread). Asks how it
/// ended, not whether: a turn that ends itself while its code still runs
/// keeps writing.
pub fn ended_here() -> bool {
    TURN.try_with(|turn| turn.ended_from_outside()).unwrap_or(false)
}

/// Settles a turn's backstop as it drops ([`Backstop::settle`]): hold one
/// for as long as the turn's code may run, whatever way it ends.
pub struct Settled(pub Arc<Backstop>);

impl Drop for Settled {
    fn drop(&mut self) {
        self.0.settle();
    }
}

/// Run a turn's (or a continuation's) future under its backstop. `None`
/// when Stop's backstop aborted it: it then ends as a stop between rounds
/// ends it, with its stopped note written once. The note is written on a
/// blocking thread and not waited for: it may wait on the database, which
/// must not hold back the turn's `done`. Every row its earlier rounds wrote
/// stays; the round it was in keeps what it had saved. Inside it,
/// [`ended_here`] says whether the turn was ended from outside.
pub async fn run_under<T>(
    backstop: &Arc<Backstop>,
    registration: AbortRegistration,
    turn: impl std::future::Future<Output = T>,
) -> Option<T> {
    let turn = TURN.scope(Arc::clone(backstop), turn);
    match futures_util::future::Abortable::new(turn, registration).await {
        Ok(out) => Some(out),
        Err(futures_util::future::Aborted) => {
            let (phase, took) = backstop.phase();
            tracing::warn!(
                thread_id = %backstop.thread_id,
                phase,
                in_phase_ms = took.as_millis() as u64,
                "Talk turn aborted after Stop"
            );
            let note = Arc::clone(backstop);
            drop(tokio::task::spawn_blocking(move || note.write_note()));
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::future::Abortable;

    const QUICK: Grace =
        Grace { stop: Duration::from_millis(200), abort: Duration::from_millis(200), winding: Duration::from_secs(10) };

    /// A backstop whose release, `done` and note are counted.
    fn counted(thread: &str) -> (Arc<Backstop>, AbortRegistration, Arc<Mutex<Vec<&'static str>>>) {
        let (b, reg) = Backstop::new(thread);
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s = Arc::clone(&seen);
        b.on_release(move || s.lock().push("release"));
        let s = Arc::clone(&seen);
        b.on_done(move || s.lock().push("done"));
        let s = Arc::clone(&seen);
        b.on_note(move |_| s.lock().push("note"));
        (b, reg, seen)
    }

    fn wait_until(what: &str, f: impl Fn() -> bool) {
        let started = Instant::now();
        while !f() {
            assert!(started.elapsed() < Duration::from_secs(5), "never: {what}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// What the watch did, in order: `deny t1`, `interrupt t1`.
    type StepLog = Arc<Mutex<Vec<String>>>;

    /// A watch's `deny` and `interrupt`, logged.
    fn step_log() -> (StepLog, impl Fn(&str) + Send + 'static, impl FnOnce(&str) + Send + 'static) {
        let log = Arc::new(Mutex::new(Vec::new()));
        let (d, i) = (Arc::clone(&log), Arc::clone(&log));
        (log, move |thread: &str| d.lock().push(format!("deny {thread}")), move |thread: &str| i.lock().push(format!("interrupt {thread}")))
    }

    #[test]
    fn a_turn_ends_once_released_before_done() {
        let (b, _reg, seen) = counted("t1");
        assert!(b.finish());
        assert!(!b.finish(), "a second ending does nothing");
        assert_eq!(*seen.lock(), ["release", "done"]);
        assert!(b.claim_note());
        b.write_note();
        assert_eq!(*seen.lock(), ["release", "done"], "the note was claimed by the turn's own ending");
    }

    #[test]
    fn a_turn_that_ends_within_the_grace_is_left_alone() {
        let (b, _reg, seen) = counted("t1");
        let (steps, deny, interrupt) = step_log();
        b.set_in_shell(true);
        b.watch(QUICK, deny, interrupt);
        b.finish();
        std::thread::sleep(QUICK.stop + QUICK.abort + Duration::from_millis(200));
        assert_eq!(*seen.lock(), ["release", "done"], "no note, no second done");
        assert!(steps.lock().is_empty(), "nothing was denied, interrupted or aborted");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_turn_stuck_at_an_await_is_aborted_there() {
        let (b, reg, seen) = counted("t1");
        b.enter("round 3: tool mcp__tracker__activity");
        let turn = Abortable::new(std::future::pending::<()>(), reg);
        let started = Instant::now();
        let grace = Grace { stop: Duration::from_millis(200), abort: Duration::from_secs(10), ..QUICK };
        let (steps, deny, interrupt) = step_log();
        b.watch(grace, deny, interrupt);
        assert!(tokio::time::timeout(Duration::from_secs(5), turn).await.expect("aborted in time").is_err(), "the abort lands at the await");
        assert!(started.elapsed() >= grace.stop);
        // Cards raised since Stop are denied once the turn is found still
        // running and again right before the abort; no shell, no interrupt.
        assert_eq!(*steps.lock(), ["deny t1", "deny t1"]);
        assert!(seen.lock().is_empty(), "the turn's own ending runs next, not the watch's");
        assert_eq!(b.phase().0, "round 3: tool mcp__tracker__activity", "the log names where it was stuck");
        // That ending: the watch sees it and does nothing more.
        assert!(b.finish());
        assert_eq!(*seen.lock(), ["release", "done"]);
    }

    #[test]
    fn a_turn_blocked_outside_an_await_is_ended_from_outside_once() {
        let (b, _reg, seen) = counted("t1");
        b.set_usage(TurnUsage { input: 7, ..TurnUsage::default() });
        let (steps, deny, interrupt) = step_log();
        b.set_in_shell(true);
        b.watch(QUICK, deny, interrupt);
        b.watch(QUICK, |_| panic!("a second Stop starts no second watch"), |_| panic!("nor interrupts twice"));
        wait_until("the turn ends from outside", || b.ended());
        wait_until("its note is written", || seen.lock().len() == 3);
        assert_eq!(*seen.lock(), ["release", "done", "note"]);
        assert_eq!(*steps.lock(), ["deny t1", "deny t1", "interrupt t1"], "a turn in the shared shell has it interrupted");
        // The blocked turn comes back later: its own ending finds both taken.
        assert!(!b.finish());
        assert!(!b.claim_note());
        assert_eq!(seen.lock().len(), 3);
        // Ended from outside, it unwinds until its code is done.
        assert!(b.ended_from_outside() && b.unwinding());
        drop(Settled(Arc::clone(&b)));
        assert!(!b.unwinding());
    }

    #[test]
    fn a_turn_that_ends_on_its_own_never_unwinds() {
        let (b, _reg, _seen) = counted("t1");
        assert!(b.finish());
        assert!(!b.ended_from_outside() && !b.unwinding());
        assert_eq!(b.thread_id(), "t1");
    }

    /// A turn ended from outside comes back from where it was blocked: from
    /// then on its own code knows (`ended_here`), so its writes are dropped
    /// (#1684). Before the end, and outside any turn, it reads `false`.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_turn_ended_from_outside_knows_it_when_it_comes_back() {
        let (b, reg, seen) = counted("t1");
        let (unblock, blocked) = std::sync::mpsc::channel::<()>();
        let turn = async move {
            let before = ended_here();
            // Blocked outside any await: no abort lands here.
            blocked.recv().unwrap();
            (before, ended_here())
        };
        let runs = Arc::clone(&b);
        let running = tokio::spawn(async move { run_under(&runs, reg, turn).await });
        let (_steps, deny, interrupt) = step_log();
        b.watch(QUICK, deny, interrupt);
        let ended = Arc::clone(&b);
        tokio::task::spawn_blocking(move || wait_until("the turn ends from outside", || ended.ended())).await.unwrap();
        assert!(b.unwinding());
        unblock.send(()).unwrap();
        let (before, after) = running.await.unwrap().expect("it never reached an await, so no abort landed");
        assert!(!before, "a running turn may write");
        assert!(after, "once ended from outside, it may not");
        assert!(!ended_here(), "outside a turn");
        wait_until("its note is written", || seen.lock().len() == 3);
    }

    /// A command exiting after Ctrl-C, or a fan-out stopping, is waited for
    /// past the usual grace: what it finishes lands, and nothing is aborted.
    /// The watch says so once.
    #[test]
    fn a_turn_winding_down_is_waited_for() {
        let (b, _reg, seen) = counted("t1");
        let waits = Arc::new(Mutex::new(Vec::new()));
        let w = Arc::clone(&waits);
        b.on_wait(move |why, left| w.lock().push((why, left)));
        b.set_winding(Some(Winding::Command));
        b.set_in_shell(true);
        let (steps, deny, interrupt) = step_log();
        let grace = Grace { stop: Duration::from_millis(100), abort: Duration::from_millis(300), winding: Duration::from_secs(5) };
        b.watch(grace, deny, interrupt);
        // The command exits 1 s after Stop; the turn saves its row and ends.
        std::thread::sleep(Duration::from_secs(1));
        b.set_winding(None);
        std::thread::sleep(Duration::from_millis(100));
        assert!(b.finish());
        std::thread::sleep(grace.abort + Duration::from_millis(200));
        assert_eq!(*steps.lock(), ["deny t1"], "denied once it was found running, never aborted");
        assert_eq!(*seen.lock(), ["release", "done"]);
        let waits = waits.lock();
        assert_eq!(waits.len(), 1, "said once");
        assert_eq!(waits[0].0, Winding::Command);
        assert!(waits[0].1 <= grace.winding - grace.stop && waits[0].1 > Duration::from_secs(4), "{:?}", waits[0].1);
    }

    #[test]
    fn a_turn_winding_down_past_its_cap_is_aborted() {
        let (b, _reg, seen) = counted("t1");
        b.set_winding(Some(Winding::SubAgents));
        let (steps, deny, interrupt) = step_log();
        let grace = Grace { stop: Duration::from_millis(100), abort: Duration::from_millis(100), winding: Duration::from_millis(700) };
        let started = Instant::now();
        b.watch(grace, deny, interrupt);
        wait_until("the turn ends from outside", || b.ended());
        assert!(started.elapsed() >= grace.winding, "{:?}", started.elapsed());
        assert_eq!(*steps.lock(), ["deny t1", "deny t1"], "denied at the grace and again before the abort");
        wait_until("its note is written", || seen.lock().len() == 3);
    }

    /// A card raised in the race just after Stop is denied as soon as the
    /// watch finds the turn still running, not only at the abort: a fan-out
    /// it held can then wind down well before the cap (#1685).
    #[test]
    fn a_turn_still_running_at_the_grace_has_its_cards_denied_then() {
        let (b, _reg, _seen) = counted("t1");
        b.set_winding(Some(Winding::SubAgents));
        let (steps, deny, interrupt) = step_log();
        let grace = Grace { stop: Duration::from_millis(100), abort: Duration::from_millis(100), winding: Duration::from_secs(10) };
        let started = Instant::now();
        b.watch(grace, deny, interrupt);
        wait_until("the first denial", || !steps.lock().is_empty());
        let took = started.elapsed();
        assert!(took >= grace.stop && took < Duration::from_secs(2), "{took:?}");
        assert_eq!(*steps.lock(), ["deny t1"]);
        // The fan-out, freed, saves its rows and the turn ends on its own.
        b.set_winding(None);
        assert!(b.finish());
        std::thread::sleep(grace.abort + Duration::from_millis(200));
        assert_eq!(*steps.lock(), ["deny t1"], "no abort");
    }

    /// A turn that isn't winding down but waits on a card ends on its own
    /// once the watch denies it: it is given [`AFTER_DENIAL`], not aborted
    /// the moment after the denial.
    #[test]
    fn a_turn_freed_by_the_denial_ends_on_its_own() {
        let (b, _reg, seen) = counted("t1");
        let (steps, deny, interrupt) = step_log();
        let grace = Grace { stop: Duration::from_millis(100), abort: Duration::from_millis(100), winding: Duration::from_secs(10) };
        b.watch(grace, deny, interrupt);
        wait_until("the denial", || !steps.lock().is_empty());
        // The card's wait ends; the turn writes its rows and ends.
        std::thread::sleep(Duration::from_millis(100));
        assert!(b.finish());
        std::thread::sleep(AFTER_DENIAL + grace.abort);
        assert_eq!(*steps.lock(), ["deny t1"], "not aborted");
        assert_eq!(*seen.lock(), ["release", "done"]);
    }

    /// Once it is no longer winding, the turn has a moment to end on its
    /// own before the abort.
    #[test]
    fn a_turn_done_winding_gets_a_moment_to_end() {
        let (b, _reg, seen) = counted("t1");
        b.set_winding(Some(Winding::Command));
        let (steps, deny, interrupt) = step_log();
        let grace = Grace { stop: Duration::from_millis(100), abort: Duration::from_millis(600), winding: Duration::from_secs(5) };
        b.watch(grace, deny, interrupt);
        std::thread::sleep(Duration::from_millis(400));
        b.set_winding(None);
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(*steps.lock(), ["deny t1"], "no abort while it can still end on its own");
        assert!(b.finish());
        std::thread::sleep(Duration::from_millis(600));
        assert_eq!(*steps.lock(), ["deny t1"]);
        assert_eq!(*seen.lock(), ["release", "done"]);
    }

    #[test]
    fn a_note_written_from_outside_carries_what_the_turn_spent() {
        let (b, _reg) = Backstop::new("t1");
        let got = Arc::new(Mutex::new(None));
        let g = Arc::clone(&got);
        b.on_note(move |u| *g.lock() = Some((u.input, u.output)));
        b.set_usage(TurnUsage { input: 120, output: 30, ..TurnUsage::default() });
        b.write_note();
        b.write_note();
        assert_eq!(*got.lock(), Some((120, 30)));
    }
}
