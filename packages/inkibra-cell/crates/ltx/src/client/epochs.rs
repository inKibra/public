//! A restore view over the epochs of one cell.
//!
//! A paged activation continues the chain it paged in: its first object
//! follows the cut's last txid instead of opening the epoch with a
//! whole-database snapshot (see [`crate::db::Db::seed_continuation`]). The
//! objects a restore needs can therefore span epochs. The chain walks down
//! from the newest epoch until one that opens with a snapshot, lists every
//! level of each visited epoch once, clips an epoch to the txids before the
//! next epoch's first (a fold that landed after the cut was never part of
//! it), and routes every read by txid. The planner and the page map then
//! run over it unchanged.
use crate::client::ReplicaClient;
use crate::error::Error;
use crate::error::Result;
use crate::ltx::FileInfo;
use crate::TXID;
use async_trait::async_trait;

/// Epochs listed together while a chain builds.
const EPOCH_WINDOW: usize = 8;

struct Span<C> {
    epoch: u64,
    client: C,
    /// The first txid this epoch serves; the span before it ends just short.
    lo: TXID,
    /// Files by level, clipped to this span.
    levels: Vec<Vec<FileInfo>>,
}

pub struct EpochChain<C> {
    spans: Vec<Span<C>>,
}

impl<C: ReplicaClient> EpochChain<C> {
    /// Walks `epochs` (ascending) down from the newest until an epoch that
    /// opens with a snapshot, listing every level of each visited epoch. The
    /// link below a continued epoch is the epoch whose objects, clipped to
    /// the txids before the continuation's first, end exactly at the cut; an
    /// epoch below that ends elsewhere is skipped. A fenced owner's late
    /// snapshot can land in an intermediate epoch, whole but older than the
    /// cut, and taking it as the base loses the writes between it and the
    /// cut (CelldPersistencePaged.tla, `BreakLinkByOrder`). An epoch without
    /// objects contributes nothing; no chain at all is `TxNotAvailable`.
    pub async fn build(mut epochs: Vec<(u64, C)>) -> Result<Self> {
        let mut spans: Vec<Span<C>> = Vec::new();
        // inKibra Cell: the epochs are listed a window at a time, newest
        // first, the window's listings in flight together, and then walked
        // in the same order as before. (One at a time, a restore spent
        // about 100 ms an epoch finding its objects on Cloud Storage:
        // 520 ms of 1.6 s for a chain of five. A window may list epochs
        // below the one that opens with a snapshot; they are not used.)
        let mut listed: Vec<(u64, C, Vec<Vec<FileInfo>>)> = Vec::new();
        loop {
            if listed.is_empty() {
                let window = epochs.split_off(epochs.len().saturating_sub(EPOCH_WINDOW));
                if window.is_empty() {
                    break;
                }
                // (The futures are made first, then awaited together: a
                // stream over a borrowing closure is not `Send` enough for
                // the tasks that restore.)
                let listings: Vec<_> = window.iter().map(|(_, client)| client.ltx_levels()).collect();
                let levels: Vec<Vec<Vec<FileInfo>>> = futures_util::future::try_join_all(listings).await?;
                listed = window.into_iter().zip(levels).map(|((epoch, client), levels)| (epoch, client, levels)).collect();
            }
            let Some((epoch, client, mut levels)) = listed.pop() else {
                break;
            };
            if let Some(above) = spans.last() {
                // Clip to the txids before the continuation's first, then
                // the link must end at the cut.
                for files in &mut levels {
                    files.retain(|f| f.max_txid < above.lo);
                }
                let ends = levels.iter().flatten().map(|f| f.max_txid).max();
                if ends != Some(TXID(above.lo.0 - 1)) {
                    continue;
                }
            }
            let Some(lo) = levels.iter().flatten().map(|f| f.min_txid).min() else {
                continue;
            };
            spans.push(Span {
                epoch,
                client,
                lo,
                levels,
            });
            if lo == TXID(1) {
                break;
            }
        }
        if spans.is_empty() {
            return Err(Error::TxNotAvailable);
        }
        spans.reverse();
        Ok(Self { spans })
    }

    /// The epochs in the chain, oldest first, each with the first txid it
    /// serves.
    pub fn spans(&self) -> Vec<(u64, TXID)> {
        self.spans.iter().map(|s| (s.epoch, s.lo)).collect()
    }

    /// The last txid of the chain: the cut a continuation starts after.
    pub fn max_txid(&self) -> TXID {
        self.spans
            .iter()
            .flat_map(|s| s.levels.iter().flatten())
            .map(|f| f.max_txid)
            .max()
            .unwrap_or(TXID(0))
    }

    fn span(&self, txid: TXID) -> &Span<C> {
        self.spans
            .iter()
            .rev()
            .find(|s| s.lo <= txid)
            .unwrap_or(&self.spans[0])
    }
}

#[async_trait]
impl<C: ReplicaClient> ReplicaClient for EpochChain<C> {
    async fn ltx_files(&self, level: i32, seek: TXID) -> Result<Vec<FileInfo>> {
        Ok(self
            .spans
            .iter()
            .flat_map(|s| s.levels.get(level as usize).into_iter().flatten())
            .filter(|f| f.min_txid >= seek)
            .cloned()
            .collect())
    }

    async fn open_ltx_file(&self, level: i32, min_txid: TXID, max_txid: TXID) -> Result<Vec<u8>> {
        self.span(min_txid)
            .client
            .open_ltx_file(level, min_txid, max_txid)
            .await
    }

    async fn read_range(
        &self,
        level: i32,
        min_txid: TXID,
        max_txid: TXID,
        offset: u64,
        len: u64,
    ) -> Result<Vec<u8>> {
        self.span(min_txid)
            .client
            .read_range(level, min_txid, max_txid, offset, len)
            .await
    }

    async fn write_ltx_file(
        &self,
        level: i32,
        min_txid: TXID,
        max_txid: TXID,
        data: &[u8],
    ) -> Result<FileInfo> {
        self.span(min_txid)
            .client
            .write_ltx_file(level, min_txid, max_txid, data)
            .await
    }

    async fn delete_ltx_files(&self, files: &[FileInfo]) -> Result<()> {
        for file in files {
            self.span(file.min_txid)
                .client
                .delete_ltx_files(std::slice::from_ref(file))
                .await?;
        }
        Ok(())
    }

    async fn delete_all(&self) -> Result<()> {
        Err(Error::Other("an epoch chain is a restore view".into()))
    }
}

#[cfg(test)]
mod chain_listing_tests {
    use super::*;
    use crate::client::object_store::{ObjectStoreClient, ObjectStoreConfig};
    use crate::ltx;
    use object_store::memory::InMemory;
    use object_store::path::Path as ObjPath;
    use object_store::{ObjectStore, PutPayload};
    use std::sync::Arc;

    fn client(store: &Arc<InMemory>, epoch: u64) -> ObjectStoreClient {
        ObjectStoreClient::with_store(ObjectStoreConfig { path: format!("cell/ltx/e{epoch}"), ..Default::default() }, store.clone())
    }

    async fn put(store: &Arc<InMemory>, epoch: u64, level: i32, min: u64, max: u64) {
        let key = format!("cell/ltx/e{epoch}/{level:04x}/{}", ltx::format_filename(TXID(min), TXID(max)));
        store.put(&ObjPath::from(key), PutPayload::from(vec![0u8; 8])).await.unwrap();
    }

    /// One listing of an epoch's path gives what its levels give one by one,
    /// and passes over what is not a level's file.
    #[tokio::test]
    async fn one_listing_is_the_levels_listed_one_by_one() {
        let store = Arc::new(InMemory::new());
        put(&store, 1, 9, 1, 5).await;
        put(&store, 1, 0, 7, 7).await;
        put(&store, 1, 0, 6, 6).await;
        put(&store, 1, 1, 6, 7).await;
        for stray in ["cell/ltx/e1/notes.json", "cell/ltx/e1/0000/not-ltx", "cell/ltx/e1/zzzz/0000000000000001-0000000000000001.ltx", "cell/ltx/e1/00ff/0000000000000001-0000000000000001.ltx"] {
            store.put(&ObjPath::from(stray), PutPayload::from(vec![0u8; 1])).await.unwrap();
        }
        let client = client(&store, 1);
        let together = client.ltx_levels().await.unwrap();
        assert_eq!(together.len(), crate::compaction_level::SNAPSHOT_LEVEL as usize + 1);
        for (level, files) in together.iter().enumerate() {
            let alone = client.ltx_files(level as i32, TXID(0)).await.unwrap();
            let spans = |files: &[FileInfo]| files.iter().map(|f| (f.level, f.min_txid.0, f.max_txid.0, f.size)).collect::<Vec<_>>();
            assert_eq!(spans(files), spans(&alone), "level {level}");
        }
        assert_eq!(together[0].iter().map(|f| f.min_txid.0).collect::<Vec<_>>(), vec![6, 7]);
        assert_eq!(together[9].len(), 1);
    }

    /// A chain longer than one window of epochs is the chain the walk made
    /// one epoch at a time: down to the epoch that opens with a snapshot,
    /// past an epoch that does not end at the cut, and no further.
    #[tokio::test]
    async fn a_chain_over_more_epochs_than_a_window() {
        let store = Arc::new(InMemory::new());
        // Below the base: never part of the chain.
        put(&store, 1, 9, 1, 3).await;
        put(&store, 2, 0, 4, 4).await;
        // The base, then one change an epoch, for more than a window.
        put(&store, 3, 9, 1, 10).await;
        let last = 3 + EPOCH_WINDOW as u64 + 3;
        for epoch in 4..=last {
            put(&store, epoch, 0, 7 + epoch, 7 + epoch).await;
        }
        // A fenced owner's late object in an epoch between: it does not end at the cut above it.
        put(&store, 100, 0, 9, 9).await;
        let mut epochs: Vec<(u64, ObjectStoreClient)> = (1..=last).map(|epoch| (epoch, client(&store, epoch))).collect();
        epochs.insert(4, (100, client(&store, 100)));
        // (`build` takes them oldest first; the stray epoch sits between 4 and 5.)
        let chain = EpochChain::build(epochs).await.unwrap();
        let spans = chain.spans();
        assert_eq!(spans.first(), Some(&(3, TXID(1))));
        assert_eq!(spans.len(), (last - 3 + 1) as usize);
        assert!(spans.iter().all(|(epoch, _)| *epoch != 100 && *epoch >= 3));
        assert_eq!(chain.max_txid(), TXID(7 + last));
    }
}
