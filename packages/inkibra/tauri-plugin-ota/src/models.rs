use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub enum UpdateStatus {
    Ready,
    Error,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UpdateManifest {
    pub version: String,
    pub url: String,
    pub hash: String,
    pub notes: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub update: Option<String>,
    pub manifest: Option<UpdateManifest>,
    pub error: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareArgs {
    pub manifest_url: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "lowercase")]
pub enum BundleFormat {
    Esm,
    Iife,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ClientBundleChunk {
    pub url: String,
    pub hash: Option<String>,
    pub full_hash: Option<String>,
    pub import_path: Option<String>,
    pub kind: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ClientBundleManifest {
    pub version: String,
    pub build_number: Option<u64>,
    pub entry_url: String,
    pub entry_hash: Option<String>,
    pub entry_full_hash: String,
    pub bundle_hash: Option<String>,
    pub bundle_full_hash: Option<String>,
    pub chunks: Vec<ClientBundleChunk>,
    pub chunk_map: Option<HashMap<String, String>>,
    pub css_url: Option<String>,
    pub css_hash: Option<String>,
    pub css_full_hash: Option<String>,
    pub outputs: Option<Vec<ClientBundleChunk>>,
    pub format: Option<BundleFormat>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleUpdateInfo {
    pub manifest: Option<ClientBundleManifest>,
    pub base_path: Option<String>,
    pub update: Option<bool>,
    pub error: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareBundleArgs {
    pub manifest_url: String,
}

/// The manifest-selected relationship of an active asset to the WebView bundle.
#[derive(Debug, Serialize, Deserialize, Clone, Copy, Eq, PartialEq, Ord, PartialOrd)]
#[serde(rename_all = "camelCase")]
pub enum ActiveBundleAssetLoadScope {
    Loaded,
    Eligible,
}

/// The result of independently measuring an active asset on disk.
#[derive(Debug, Serialize, Deserialize, Clone, Copy, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum ActiveBundleAssetMeasurementStatus {
    Valid,
    Missing,
    DigestMismatch,
    Unverified,
}

/// An independently measured active OTA asset.
///
/// `actual_digest` is always derived from the active file bytes when the file exists;
/// it is never copied from the manifest.
#[derive(Debug, Serialize, Deserialize, Clone, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ActiveBundleAssetMeasurement {
    pub relative_path: String,
    pub load_scope: ActiveBundleAssetLoadScope,
    pub expected_digest: Option<String>,
    pub actual_digest: Option<String>,
    pub status: ActiveBundleAssetMeasurementStatus,
}

/// A deterministic, read-only measurement of the bundle currently served by the OTA protocol.
#[derive(Debug, Serialize, Deserialize, Clone, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ActiveBundleMeasurement {
    pub active_bundle_id: String,
    pub active_bundle_version: String,
    pub manifest_digest: String,
    pub assets: Vec<ActiveBundleAssetMeasurement>,
}
