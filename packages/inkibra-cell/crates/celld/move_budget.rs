//! The node's budget for moving cells (inKibra/core#1488).
//!
//! Moving a cell costs bytes in memory, on the network and in CPU: a restore
//! downloads the cell's objects and builds its database image, and a handoff
//! builds the closed image and uploads it. Nothing used to bound how many ran
//! at once, so a cold start or a drain restored or snapshotted every cell
//! together, and a 4 GB node ran out of memory. Each move now reserves its
//! bytes here first and waits while the node's moves in flight would exceed
//! the budget.
//!
//! - A grant needs room, or an empty budget: a cell larger than the whole
//!   budget moves alone rather than never.
//! - Waiters are served by priority, then arrival: a restore a request is
//!   waiting on goes before a handoff snapshot. A smaller, later waiter does
//!   not overtake an earlier one of the same or higher priority, so a large
//!   cell is not starved.
//! - Dropping a permit, or abandoning a wait, returns its bytes.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

/// What a move is for, in grant order (first is served first).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum MovePriority {
    /// An activation's restore: a request or a takeover is waiting on it.
    Restore,
    /// A handoff snapshot on the node giving a cell up.
    Handoff,
}

impl MovePriority {
    fn name(self) -> &'static str {
        match self {
            Self::Restore => "restore",
            Self::Handoff => "handoff",
        }
    }
}

pub struct MoveBudget {
    capacity: u64,
    state: Mutex<State>,
}

struct State {
    in_flight: u64,
    next: u64,
    waiting: BTreeMap<(MovePriority, u64), (u64, tokio::sync::oneshot::Sender<()>)>,
}

impl MoveBudget {
    pub fn new(capacity: u64) -> Arc<Self> {
        Arc::new(Self {
            capacity: capacity.max(1),
            state: Mutex::new(State {
                in_flight: 0,
                next: 0,
                waiting: BTreeMap::new(),
            }),
        })
    }

    pub fn capacity(&self) -> u64 {
        self.capacity
    }

    pub fn in_flight(&self) -> u64 {
        self.state.lock().unwrap().in_flight
    }

    pub fn waiting(&self) -> usize {
        self.state.lock().unwrap().waiting.len()
    }

    /// Reserves `bytes` for one move, waiting for room.
    pub async fn acquire(self: &Arc<Self>, bytes: u64, priority: MovePriority) -> MovePermit {
        let started = std::time::Instant::now();
        let (key, receiver) = {
            let mut state = self.state.lock().unwrap();
            let key = (priority, state.next);
            state.next += 1;
            let (sender, receiver) = tokio::sync::oneshot::channel();
            state.waiting.insert(key, (bytes, sender));
            self.grant(&mut state);
            (key, receiver)
        };
        let mut wait = Waiting {
            budget: self,
            key,
            bytes,
            taken: false,
        };
        // The sender lives in the budget, which `self` keeps alive, and is
        // only dropped after a send: the wait ends granted.
        let _ = receiver.await;
        wait.taken = true;
        let waited_ms = started.elapsed().as_millis() as u64;
        if waited_ms >= 100 {
            tracing::info!(
                event = "move_budget_wait",
                priority = priority.name(),
                bytes,
                waited_ms,
                capacity = self.capacity,
                "a cell move waited for the node's move budget"
            );
        }
        MovePermit {
            budget: self.clone(),
            bytes,
        }
    }

    /// Grants waiters in order while the head fits.
    fn grant(&self, state: &mut State) {
        while let Some((_, (bytes, _))) = state.waiting.first_key_value() {
            let bytes = *bytes;
            if state.in_flight != 0 && state.in_flight.saturating_add(bytes) > self.capacity {
                break;
            }
            let (_, (bytes, sender)) = state.waiting.pop_first().expect("a head exists");
            state.in_flight += bytes;
            if sender.send(()).is_err() {
                // The waiter is gone (its `Waiting` guard refunds only what
                // it took, which is nothing): return the bytes now.
                state.in_flight -= bytes;
            }
        }
    }

    fn release(&self, bytes: u64) {
        let mut state = self.state.lock().unwrap();
        state.in_flight = state.in_flight.saturating_sub(bytes);
        self.grant(&mut state);
    }
}

/// An abandoned wait (its future dropped) leaves the queue, or returns a
/// grant it never took.
struct Waiting<'a> {
    budget: &'a Arc<MoveBudget>,
    key: (MovePriority, u64),
    bytes: u64,
    taken: bool,
}

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        if self.taken {
            return;
        }
        let mut state = self.budget.state.lock().unwrap();
        if state.waiting.remove(&self.key).is_none() {
            // Granted after the receiver stopped being polled.
            state.in_flight = state.in_flight.saturating_sub(self.bytes);
        }
        self.budget.grant(&mut state);
    }
}

/// Bytes reserved for one move; returned on drop.
pub struct MovePermit {
    budget: Arc<MoveBudget>,
    bytes: u64,
}

impl Drop for MovePermit {
    fn drop(&mut self) {
        self.budget.release(self.bytes);
    }
}

/// The node's move budget: `CELLD_MOVE_BUDGET_BYTES`, or a sixteenth of the
/// node's memory between 64 MiB and 1 GiB (256 MiB on a 4 GiB node: about
/// five of spike 13's 52 MB cells at once).
pub fn budget_bytes(env: Option<u64>, total_memory: Option<u64>) -> u64 {
    const MIN: u64 = 64 << 20;
    const MAX: u64 = 1 << 30;
    match env {
        Some(bytes) => bytes,
        None => total_memory.map_or(256 << 20, |memory| (memory / 16).clamp(MIN, MAX)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    async fn granted(future: impl std::future::Future<Output = MovePermit>) -> Option<MovePermit> {
        tokio::time::timeout(Duration::from_millis(50), future)
            .await
            .ok()
    }

    #[tokio::test]
    async fn moves_wait_past_the_budget_and_go_as_room_returns() {
        let budget = MoveBudget::new(100);
        let a = budget.acquire(60, MovePriority::Restore).await;
        let _b = budget.acquire(40, MovePriority::Restore).await;
        assert_eq!(budget.in_flight(), 100);
        let budget_ = budget.clone();
        let c = tokio::spawn(async move { budget_.acquire(50, MovePriority::Restore).await });
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(
            !c.is_finished(),
            "a third move waits while the budget is full"
        );
        drop(a);
        let _c = c.await.unwrap();
        assert_eq!(budget.in_flight(), 90);
    }

    #[tokio::test]
    async fn a_cell_larger_than_the_budget_moves_alone() {
        let budget = MoveBudget::new(100);
        let whale = granted(budget.acquire(500, MovePriority::Handoff)).await;
        assert!(whale.is_some(), "an empty budget admits an oversized move");
        assert!(
            granted(budget.acquire(1, MovePriority::Restore))
                .await
                .is_none(),
            "nothing joins it"
        );
        drop(whale);
        assert!(granted(budget.acquire(1, MovePriority::Restore))
            .await
            .is_some());
    }

    #[tokio::test]
    async fn a_restore_goes_before_an_earlier_handoff() {
        let budget = MoveBudget::new(100);
        let full = budget.acquire(100, MovePriority::Restore).await;
        let (b1, b2) = (budget.clone(), budget.clone());
        let handoff = tokio::spawn(async move { b1.acquire(80, MovePriority::Handoff).await });
        tokio::time::sleep(Duration::from_millis(10)).await;
        let restore = tokio::spawn(async move { b2.acquire(80, MovePriority::Restore).await });
        tokio::time::sleep(Duration::from_millis(10)).await;
        drop(full);
        let restore = restore.await.unwrap();
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert!(
            !handoff.is_finished(),
            "the handoff waits behind the restore"
        );
        drop(restore);
        let _handoff = handoff.await.unwrap();
    }

    #[tokio::test]
    async fn a_smaller_later_move_does_not_overtake() {
        let budget = MoveBudget::new(100);
        let held = budget.acquire(50, MovePriority::Restore).await;
        let b1 = budget.clone();
        let large = tokio::spawn(async move { b1.acquire(80, MovePriority::Restore).await });
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert!(
            granted(budget.acquire(10, MovePriority::Restore))
                .await
                .is_none(),
            "a small move queues behind the large one instead of starving it"
        );
        drop(held);
        let _large = large.await.unwrap();
    }

    #[tokio::test]
    async fn an_abandoned_wait_returns_nothing_it_did_not_take() {
        let budget = MoveBudget::new(100);
        let held = budget.acquire(100, MovePriority::Restore).await;
        assert!(granted(budget.acquire(30, MovePriority::Restore))
            .await
            .is_none());
        assert_eq!(budget.waiting(), 0, "the abandoned waiter left the queue");
        drop(held);
        assert_eq!(budget.in_flight(), 0);
        assert!(granted(budget.acquire(100, MovePriority::Restore))
            .await
            .is_some());
    }

    #[test]
    fn the_default_budget_is_a_sixteenth_of_memory() {
        assert_eq!(budget_bytes(None, Some(4 << 30)), 256 << 20);
        assert_eq!(
            budget_bytes(None, Some(512 << 20)),
            64 << 20,
            "at least 64 MiB"
        );
        assert_eq!(budget_bytes(None, Some(64 << 30)), 1 << 30, "at most 1 GiB");
        assert_eq!(
            budget_bytes(Some(10 << 20), Some(4 << 30)),
            10 << 20,
            "the setting wins"
        );
    }
}
