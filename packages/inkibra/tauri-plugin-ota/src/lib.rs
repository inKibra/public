use reqwest::{Response as ReqwestResponse, Url};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{
    http::{header, Method, Request, Response, StatusCode},
    plugin::{Builder, TauriPlugin},
    AppHandle, Manager, Runtime, UriSchemeContext,
};

pub use error::{Error, Result};
pub use models::*;

mod commands;
mod error;
mod models;
mod path_mapping;
use path_mapping::{BundleId, CacheRelativePath};

const OTA_HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const OTA_HTTP_REQUEST_TIMEOUT: Duration = Duration::from_secs(90);

fn ota_http_client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .connect_timeout(OTA_HTTP_CONNECT_TIMEOUT)
        .timeout(OTA_HTTP_REQUEST_TIMEOUT)
        .build()
        .map_err(Error::from)
}

fn map_http_error(url: &str, error: reqwest::Error) -> Error {
    if error.is_timeout() {
        Error::Network(format!("Request timed out for URL {url}"))
    } else {
        Error::Network(format!("Request failed for URL {url}: {error}"))
    }
}

async fn send_http_request(client: &reqwest::Client, url: &str) -> Result<ReqwestResponse> {
    client
        .get(url)
        .send()
        .await
        .map_err(|error| map_http_error(url, error))
}

/// Extensions to [`tauri::AppHandle`] to access the OTA APIs.
pub trait OTAExt<R: Runtime> {
    fn ota_manager(&self) -> &UpdateManager<R>;
}

impl<R: Runtime, T: Manager<R>> crate::OTAExt<R> for T {
    fn ota_manager(&self) -> &UpdateManager<R> {
        self.state::<UpdateManager<R>>().inner()
    }
}

/// Initializes the plugin.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("ota")
        .invoke_handler(tauri::generate_handler![
            commands::prepare,
            commands::prepare_bundle
        ])
        .register_uri_scheme_protocol("ota", handle_ota_protocol_request)
        .setup(|app, _api| {
            app.manage(UpdateManager::new(app.clone()));
            Ok(())
        })
        .build()
}
fn handle_ota_protocol_request<R: Runtime>(
    context: UriSchemeContext<'_, R>,
    request: Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    if request.method() == Method::OPTIONS {
        return protocol_response(
            StatusCode::NO_CONTENT,
            "text/plain; charset=utf-8",
            Vec::new(),
        );
    }
    if request.method() != Method::GET && request.method() != Method::HEAD {
        return protocol_response(
            StatusCode::METHOD_NOT_ALLOWED,
            "text/plain; charset=utf-8",
            b"Method not allowed".to_vec(),
        );
    }

    let (bundle_id, relative_path) =
        match CacheRelativePath::from_protocol_path(request.uri().path()) {
            Ok(parsed) => parsed,
            Err(err) => {
                return protocol_response(
                    StatusCode::BAD_REQUEST,
                    "text/plain; charset=utf-8",
                    err.to_string().into_bytes(),
                );
            }
        };
    let bundle_storage_dir = context
        .app_handle()
        .path()
        .app_cache_dir()
        .map(|path| path.join("ota"));
    let bundle_storage_dir = match bundle_storage_dir {
        Ok(bundle_storage_dir) => bundle_storage_dir,
        Err(err) => {
            return protocol_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "text/plain; charset=utf-8",
                err.to_string().into_bytes(),
            );
        }
    };
    if !is_active_bundle(&bundle_storage_dir, &bundle_id) {
        return protocol_response(
            StatusCode::NOT_FOUND,
            "text/plain; charset=utf-8",
            b"OTA asset not found".to_vec(),
        );
    }
    let version_dir = bundle_storage_dir.join(bundle_id.as_str());
    if !bundle_manifest_allows_asset(&version_dir, &bundle_id, &relative_path) {
        return protocol_response(
            StatusCode::NOT_FOUND,
            "text/plain; charset=utf-8",
            b"OTA asset not found".to_vec(),
        );
    }
    let asset_path = relative_path.to_disk_path(&version_dir);
    let content_type = match content_type_for_path(&asset_path) {
        Some(content_type) => content_type,
        None => {
            return protocol_response(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "text/plain; charset=utf-8",
                b"Unsupported OTA asset type".to_vec(),
            );
        }
    };
    if !is_regular_file_contained_in(&version_dir, &asset_path) {
        return protocol_response(
            StatusCode::NOT_FOUND,
            "text/plain; charset=utf-8",
            b"OTA asset not found".to_vec(),
        );
    }

    let bytes = match fs::read(&asset_path) {
        Ok(bytes) => bytes,
        Err(err) => {
            return protocol_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "text/plain; charset=utf-8",
                err.to_string().into_bytes(),
            );
        }
    };
    let body = if request.method() == Method::HEAD {
        Vec::new()
    } else {
        bytes
    };
    protocol_response(StatusCode::OK, content_type, body)
}

fn protocol_response(
    status: StatusCode,
    content_type: &'static str,
    body: Vec<u8>,
) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, HEAD, OPTIONS")
        .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "Content-Type")
        .header("X-Content-Type-Options", "nosniff")
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn content_type_for_path(path: &Path) -> Option<&'static str> {
    match path.extension().and_then(|extension| extension.to_str()) {
        Some("js") | Some("mjs") => Some("text/javascript; charset=utf-8"),
        Some("css") => Some("text/css; charset=utf-8"),
        Some("wasm") => Some("application/wasm"),
        Some("json") => Some("application/json; charset=utf-8"),
        Some("html") => Some("text/html; charset=utf-8"),
        Some("svg") => Some("image/svg+xml"),
        Some("png") => Some("image/png"),
        Some("jpg") | Some("jpeg") => Some("image/jpeg"),
        Some("webp") => Some("image/webp"),
        Some("gif") => Some("image/gif"),
        // Delivered stylesheets reference their fonts relative to themselves.
        Some("woff2") => Some("font/woff2"),
        Some("woff") => Some("font/woff"),
        Some("ttf") => Some("font/ttf"),
        Some("otf") => Some("font/otf"),
        _ => None,
    }
}

fn is_active_bundle(bundle_storage_dir: &Path, bundle_id: &BundleId) -> bool {
    let current_version_path = bundle_storage_dir.join("current-version.txt");
    let Ok(current_version) = fs::read_to_string(current_version_path) else {
        return false;
    };
    BundleId::parse(current_version.trim())
        .is_ok_and(|current_bundle_id| current_bundle_id == *bundle_id)
}

fn bundle_manifest_allows_asset(
    version_dir: &Path,
    bundle_id: &BundleId,
    relative_path: &CacheRelativePath,
) -> bool {
    let manifest_path = version_dir.join("manifest.json");
    let manifest_json = match fs::read_to_string(manifest_path) {
        Ok(manifest_json) => manifest_json,
        Err(_) => return false,
    };
    let manifest: ClientBundleManifest = match serde_json::from_str(&manifest_json) {
        Ok(manifest) => manifest,
        Err(_) => return false,
    };
    manifest_url_matches(&manifest.entry_url, bundle_id, relative_path)
        || manifest
            .chunks
            .iter()
            .any(|chunk| manifest_url_matches(&chunk.url, bundle_id, relative_path))
        || manifest.outputs.as_ref().is_some_and(|outputs| {
            outputs
                .iter()
                .any(|output| manifest_url_matches(&output.url, bundle_id, relative_path))
        })
        || manifest.chunk_map.as_ref().is_some_and(|chunk_map| {
            chunk_map
                .values()
                .any(|url| manifest_url_matches(url, bundle_id, relative_path))
        })
        || manifest
            .css_url
            .as_ref()
            .is_some_and(|url| manifest_url_matches(url, bundle_id, relative_path))
}

fn manifest_url_matches(
    url: &str,
    bundle_id: &BundleId,
    relative_path: &CacheRelativePath,
) -> bool {
    let Ok(parsed_url) = Url::parse(url) else {
        return false;
    };
    if parsed_url.scheme() != "ota" {
        return false;
    }
    let Ok((parsed_bundle_id, parsed_relative_path)) =
        CacheRelativePath::from_protocol_path(parsed_url.path())
    else {
        return false;
    };
    parsed_bundle_id == *bundle_id
        && parsed_relative_path.encoded_path() == relative_path.encoded_path()
}

fn is_regular_file_contained_in(root: &Path, path: &Path) -> bool {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return false;
    };
    if !metadata.file_type().is_file() || metadata.file_type().is_symlink() {
        return false;
    }
    let Ok(root) = root.canonicalize() else {
        return false;
    };
    let Ok(path) = path.canonicalize() else {
        return false;
    };
    path.starts_with(root)
}

/// Update manager that handles the OTA update process
pub struct UpdateManager<R: Runtime> {
    app_handle: AppHandle<R>,
    update_state: Mutex<UpdateState>,
}

struct UpdateState {
    current_version: Option<String>,
    last_error: Option<String>,
    update_in_progress: bool,
    latest_manifest: Option<UpdateManifest>,
    bundle_update_in_progress: bool,
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum ActiveBundleAssetDigestMatch {
    Exact,
    Prefix,
}

#[derive(Clone)]
struct ActiveBundleAssetExpectation {
    digest: String,
    matching: ActiveBundleAssetDigestMatch,
}

struct ActiveBundleAssetDescriptor {
    relative_path: CacheRelativePath,
    load_scope: ActiveBundleAssetLoadScope,
    expectation: Option<ActiveBundleAssetExpectation>,
}

struct BundleUpdateGuard<'a, R: Runtime> {
    manager: &'a UpdateManager<R>,
}

impl<R: Runtime> Drop for BundleUpdateGuard<'_, R> {
    fn drop(&mut self) {
        let mut state = self.manager.update_state.lock().unwrap();
        state.bundle_update_in_progress = false;
    }
}

impl<R: Runtime> UpdateManager<R> {
    pub fn new(app_handle: AppHandle<R>) -> Self {
        // Initialize update state
        let update_state = Mutex::new(UpdateState {
            current_version: None,
            last_error: None,
            update_in_progress: false,
            latest_manifest: None,
            bundle_update_in_progress: false,
        });

        // Create the update manager
        let manager = Self {
            app_handle,
            update_state,
        };

        // Try to load the current version
        if let Ok(version) = manager.load_current_version() {
            let mut state = manager.update_state.lock().unwrap();
            state.current_version = Some(version.clone());

            // Try to load the manifest
            let _ = manager.load_manifest(&version);
        }

        manager
    }

    // Get the cache directory where updates are stored
    fn get_storage_dir(&self) -> PathBuf {
        self.app_handle.path().app_cache_dir().unwrap()
    }

    // Get the path to store version info
    fn get_version_file_path(&self) -> PathBuf {
        self.get_storage_dir().join("current-version.txt")
    }

    // Get the path for storing manifest
    fn get_manifest_path(&self, version: &str) -> PathBuf {
        self.get_storage_dir()
            .join(format!("manifest-{}.json", version))
    }

    // Get the path for storing the update content
    fn get_update_content_path(&self, version: &str) -> PathBuf {
        self.get_storage_dir()
            .join(format!("update-content-{}.js", version))
    }

    // Load the current version from storage
    fn load_current_version(&self) -> Result<String> {
        let version_path = self.get_version_file_path();
        if !version_path.exists() {
            return Err(Error::NoUpdateAvailable);
        }

        let version = fs::read_to_string(version_path)?;
        Ok(version.trim().to_string())
    }

    // Load the manifest for a specific version
    fn load_manifest(&self, version: &str) -> Result<UpdateManifest> {
        let manifest_path = self.get_manifest_path(version);
        if !manifest_path.exists() {
            return Err(Error::MissingConfig("Manifest not found".into()));
        }

        let manifest_json = fs::read_to_string(manifest_path)?;
        let manifest: UpdateManifest = serde_json::from_str(&manifest_json)?;
        Ok(manifest)
    }

    // Load the update content for a specific version
    fn load_update_content(&self, version: &str) -> Result<String> {
        let content_path = self.get_update_content_path(version);
        if !content_path.exists() {
            return Err(Error::MissingConfig("Update content not found".into()));
        }

        let content = fs::read_to_string(content_path)?;
        Ok(content)
    }

    // Save current version to storage
    fn save_current_version(&self, version: &str) -> Result<()> {
        let version_path = self.get_version_file_path();

        // Ensure directory exists
        if let Some(parent) = version_path.parent() {
            fs::create_dir_all(parent)?;
        }

        fs::write(version_path, version)?;
        Ok(())
    }

    // Save manifest for a specific version
    fn save_manifest(&self, version: &str, manifest: &UpdateManifest) -> Result<()> {
        let manifest_path = self.get_manifest_path(version);

        // Ensure directory exists
        if let Some(parent) = manifest_path.parent() {
            fs::create_dir_all(parent)?;
        }

        let manifest_json = serde_json::to_string_pretty(manifest)?;
        fs::write(manifest_path, manifest_json)?;
        Ok(())
    }

    // Save update content for a specific version
    fn save_update_content(&self, version: &str, content: &str) -> Result<()> {
        let content_path = self.get_update_content_path(version);

        // Ensure directory exists
        if let Some(parent) = content_path.parent() {
            fs::create_dir_all(parent)?;
        }

        fs::write(content_path, content)?;
        Ok(())
    }

    // Prepare - check for updates, download and return content if available
    pub async fn prepare(&self, manifest_url: String) -> Result<UpdateInfo> {
        // Check if update already in progress
        {
            let in_progress = {
                let state = self.update_state.lock().unwrap();
                state.update_in_progress
            };

            if in_progress {
                return Err(Error::UpdateInProgress);
            }
        }

        // Set update in progress
        {
            let mut state = self.update_state.lock().unwrap();
            state.update_in_progress = true;
        }

        // Fetch manifest
        let manifest_result = self.fetch_manifest(&manifest_url).await;
        let manifest = match manifest_result {
            Ok(m) => m,
            Err(e) => {
                // Update state with error
                {
                    let mut state = self.update_state.lock().unwrap();
                    state.last_error = Some(e.to_string());
                    state.update_in_progress = false;
                }

                // Try to load existing manifest and content if available
                let current_version = self.load_current_version().ok();
                if let Some(version) = current_version {
                    let manifest_result = self.load_manifest(&version);
                    let content_result = self.load_update_content(&version);

                    if let (Ok(manifest), Ok(content)) = (manifest_result, content_result) {
                        return Ok(UpdateInfo {
                            update: Some(content),
                            manifest: Some(manifest),
                            error: None,
                        });
                    }
                }

                return Ok(UpdateInfo {
                    update: None,
                    manifest: None,
                    error: Some(e.to_string()),
                });
            }
        };

        // Compare versions
        let current_version = self.load_current_version().ok();
        let needs_update = match &current_version {
            Some(current) => manifest.version != *current,
            None => true,
        };

        // If no update needed
        if !needs_update {
            // Update state
            {
                let mut state = self.update_state.lock().unwrap();
                state.update_in_progress = false;
                state.current_version = current_version.clone();
                state.latest_manifest = Some(manifest.clone());
            }

            // Try to load the existing update content
            if let Some(version) = &current_version {
                if let Ok(content) = self.load_update_content(version) {
                    return Ok(UpdateInfo {
                        update: Some(content),
                        manifest: Some(manifest),
                        error: None,
                    });
                }
            }

            // If we couldn't load the content, download it again
            let content_result = self.download_update_content(&manifest, &manifest_url).await;
            match content_result {
                Ok(content) => {
                    // Save the content
                    if let Err(e) = self.save_update_content(&manifest.version, &content) {
                        println!("Failed to save update content: {}", e);
                    }

                    return Ok(UpdateInfo {
                        update: Some(content),
                        manifest: Some(manifest),
                        error: None,
                    });
                }
                Err(e) => {
                    return Ok(UpdateInfo {
                        update: None,
                        manifest: Some(manifest),
                        error: Some(format!("Failed to download content: {}", e)),
                    });
                }
            }
        }

        // Store manifest for later use
        {
            let mut state = self.update_state.lock().unwrap();
            state.latest_manifest = Some(manifest.clone());
        }

        // Download update content
        let content_result = self.download_update_content(&manifest, &manifest_url).await;
        match content_result {
            Ok(content) => {
                // Update was successful
                let _ = self.save_current_version(&manifest.version);
                let _ = self.save_manifest(&manifest.version, &manifest);
                let _ = self.save_update_content(&manifest.version, &content);

                // Update state
                {
                    let mut state = self.update_state.lock().unwrap();
                    state.update_in_progress = false;
                    state.current_version = Some(manifest.version.clone());
                }

                Ok(UpdateInfo {
                    update: Some(content),
                    manifest: Some(manifest),
                    error: None,
                })
            }
            Err(e) => {
                // Download failed
                {
                    let mut state = self.update_state.lock().unwrap();
                    state.last_error = Some(e.to_string());
                    state.update_in_progress = false;
                }

                Ok(UpdateInfo {
                    update: None,
                    manifest: None,
                    error: Some(e.to_string()),
                })
            }
        }
    }

    // Fetch manifest from server
    async fn fetch_manifest(&self, url: &str) -> Result<UpdateManifest> {
        let client = ota_http_client()?;
        let response = send_http_request(&client, url).await?;
        let manifest: UpdateManifest = response
            .json()
            .await
            .map_err(|error| map_http_error(url, error))?;
        Ok(manifest)
    }

    // Download update content and return it
    async fn download_update_content(
        &self,
        manifest: &UpdateManifest,
        manifest_url: &str,
    ) -> Result<String> {
        let client = ota_http_client()?;

        let content_url = match Url::parse(&manifest.url) {
            Ok(url) => url,
            Err(_) => {
                let base = Url::parse(manifest_url)
                    .map_err(|err| Error::Other(format!("Invalid manifest URL: {err}")))?;
                base.join(&manifest.url)
                    .map_err(|err| Error::Other(format!("Invalid update URL: {err}")))?
            }
        };
        let content_url_string = content_url.to_string();
        let response = send_http_request(&client, &content_url_string).await?;
        let content = response
            .text()
            .await
            .map_err(|error| map_http_error(&content_url_string, error))?;
        self.verify_content_hash(&content, &manifest.hash)?;
        Ok(content)
    }

    // Verify content hash
    fn verify_content_hash(&self, content: &str, expected_hash: &str) -> Result<()> {
        use sha2::{Digest, Sha256};

        // Calculate hash
        let mut hasher = Sha256::new();
        hasher.update(content.as_bytes());
        let hash = hex::encode(hasher.finalize());
        if hash != expected_hash {
            return Err(Error::HashVerificationFailed);
        }
        Ok(())
    }

    fn acquire_bundle_update_guard(&self) -> Result<BundleUpdateGuard<'_, R>> {
        let mut state = self.update_state.lock().unwrap();
        if state.bundle_update_in_progress {
            return Err(Error::UpdateInProgress);
        }
        state.bundle_update_in_progress = true;
        Ok(BundleUpdateGuard { manager: self })
    }

    fn get_bundle_storage_dir(&self) -> PathBuf {
        self.get_storage_dir().join("ota")
    }

    fn normalize_bundle_id(value: &str) -> Result<String> {
        BundleId::parse(value).map(BundleId::into_string)
    }

    fn get_bundle_version_dir(&self, version: &str) -> PathBuf {
        self.get_bundle_storage_dir().join(version)
    }

    fn get_bundle_current_version_path(&self) -> PathBuf {
        self.get_bundle_storage_dir().join("current-version.txt")
    }

    fn get_bundle_manifest_path(&self, version: &str) -> PathBuf {
        self.get_bundle_version_dir(version).join("manifest.json")
    }

    fn load_bundle_current_version(&self) -> Result<Option<String>> {
        let version_path = self.get_bundle_current_version_path();
        if !version_path.exists() {
            return Ok(None);
        }
        let version = fs::read_to_string(version_path)?;
        Ok(Some(Self::normalize_bundle_id(version.trim())?))
    }

    fn save_bundle_current_version(&self, version: &str) -> Result<()> {
        let version_path = self.get_bundle_current_version_path();
        if let Some(parent) = version_path.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(version_path, version)?;
        Ok(())
    }

    fn load_bundle_manifest(&self, version: &str) -> Result<ClientBundleManifest> {
        let manifest_path = self.get_bundle_manifest_path(version);
        if !manifest_path.exists() {
            return Err(Error::MissingConfig("Manifest not found".into()));
        }
        let manifest_json = fs::read_to_string(manifest_path)?;
        let mut manifest: ClientBundleManifest = serde_json::from_str(&manifest_json)?;
        if self.normalize_cached_bundle_manifest_urls(version, &mut manifest)? {
            self.save_bundle_manifest(version, &manifest)?;
        }
        Ok(manifest)
    }

    fn normalize_cached_bundle_manifest_urls(
        &self,
        version: &str,
        manifest: &mut ClientBundleManifest,
    ) -> Result<bool> {
        let bundle_id = BundleId::parse(version)?;
        let version_dir = self.get_bundle_version_dir(version);
        let mut changed =
            self.normalize_cached_bundle_url(&version_dir, &bundle_id, &mut manifest.entry_url)?;
        for chunk in &mut manifest.chunks {
            changed |=
                self.normalize_cached_bundle_url(&version_dir, &bundle_id, &mut chunk.url)?;
        }
        if let Some(outputs) = manifest.outputs.as_mut() {
            for output in outputs {
                changed |=
                    self.normalize_cached_bundle_url(&version_dir, &bundle_id, &mut output.url)?;
            }
        }
        if let Some(chunk_map) = manifest.chunk_map.as_mut() {
            for value in chunk_map.values_mut() {
                changed |= self.normalize_cached_bundle_url(&version_dir, &bundle_id, value)?;
            }
        }
        if let Some(css_url) = manifest.css_url.as_mut() {
            changed |= self.normalize_cached_bundle_url(&version_dir, &bundle_id, css_url)?;
        }
        Ok(changed)
    }

    fn normalize_cached_bundle_url(
        &self,
        version_dir: &Path,
        bundle_id: &BundleId,
        url: &mut String,
    ) -> Result<bool> {
        if url.starts_with("ota://") {
            return Ok(false);
        }
        let path = Path::new(url);
        let relative_path = path
            .strip_prefix(version_dir)
            .map_err(|_| Error::Other("Cached OTA manifest contains non-cache asset URL".into()))?;
        let relative_path = CacheRelativePath::from_cache_relative_path(relative_path)?;
        *url = relative_path.to_ota_url(bundle_id);
        Ok(true)
    }

    fn save_bundle_manifest(&self, version: &str, manifest: &ClientBundleManifest) -> Result<()> {
        let manifest_path = self.get_bundle_manifest_path(version);
        if let Some(parent) = manifest_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let manifest_json = serde_json::to_string_pretty(manifest)?;
        fs::write(manifest_path, manifest_json)?;
        Ok(())
    }

    fn get_bundle_id(manifest: &ClientBundleManifest) -> Result<String> {
        Self::normalize_bundle_id(
            manifest
                .bundle_full_hash
                .as_ref()
                .unwrap_or(&manifest.entry_full_hash),
        )
    }

    /// Independently measures the bundle currently selected by the OTA serving pointer.
    ///
    /// This reads the same `ota/current-version.txt` pointer and bundle directory as the
    /// `ota://` protocol handler. It does not update cached manifests, OTA state, or files.
    pub fn measure_active_bundle(&self) -> Result<ActiveBundleMeasurement> {
        let bundle_id = self
            .load_bundle_current_version()?
            .ok_or(Error::NoUpdateAvailable)?;
        let bundle_identity = BundleId::parse(&bundle_id)?;
        let version_dir = self.get_bundle_version_dir(&bundle_id);
        let manifest_path = self.get_bundle_manifest_path(&bundle_id);
        let manifest_bytes = fs::read(&manifest_path)?;
        let manifest: ClientBundleManifest = serde_json::from_slice(&manifest_bytes)?;
        let mut assets = BTreeMap::new();

        self.register_active_bundle_asset(
            &mut assets,
            &bundle_identity,
            &manifest.entry_url,
            ActiveBundleAssetLoadScope::Loaded,
            Some(ActiveBundleAssetExpectation {
                digest: manifest.entry_full_hash.clone(),
                matching: ActiveBundleAssetDigestMatch::Exact,
            }),
        )?;
        for chunk in &manifest.chunks {
            self.register_active_bundle_asset(
                &mut assets,
                &bundle_identity,
                &chunk.url,
                ActiveBundleAssetLoadScope::Eligible,
                Self::active_bundle_asset_expectation(
                    chunk.full_hash.as_deref(),
                    chunk.hash.as_deref(),
                ),
            )?;
        }
        if let Some(outputs) = manifest.outputs.as_ref() {
            for output in outputs {
                self.register_active_bundle_asset(
                    &mut assets,
                    &bundle_identity,
                    &output.url,
                    ActiveBundleAssetLoadScope::Eligible,
                    Self::active_bundle_asset_expectation(
                        output.full_hash.as_deref(),
                        output.hash.as_deref(),
                    ),
                )?;
            }
        }
        if let Some(chunk_map) = manifest.chunk_map.as_ref() {
            for url in chunk_map.values() {
                self.register_active_bundle_asset(
                    &mut assets,
                    &bundle_identity,
                    url,
                    ActiveBundleAssetLoadScope::Eligible,
                    None,
                )?;
            }
        }
        if let Some(css_url) = manifest.css_url.as_ref() {
            self.register_active_bundle_asset(
                &mut assets,
                &bundle_identity,
                css_url,
                ActiveBundleAssetLoadScope::Eligible,
                Self::active_bundle_asset_expectation(
                    manifest.css_full_hash.as_deref(),
                    manifest.css_hash.as_deref(),
                ),
            )?;
        }

        let assets = assets
            .into_iter()
            .map(|(relative_path, descriptor)| {
                self.measure_active_bundle_asset(&version_dir, relative_path, descriptor)
            })
            .collect::<Result<Vec<_>>>()?;

        Ok(ActiveBundleMeasurement {
            active_bundle_id: bundle_id,
            active_bundle_version: manifest.version,
            manifest_digest: self.compute_sha256(&manifest_bytes),
            assets,
        })
    }

    fn active_bundle_asset_expectation(
        full_hash: Option<&str>,
        short_hash: Option<&str>,
    ) -> Option<ActiveBundleAssetExpectation> {
        full_hash
            .map(|digest| ActiveBundleAssetExpectation {
                digest: digest.to_string(),
                matching: ActiveBundleAssetDigestMatch::Exact,
            })
            .or_else(|| {
                short_hash.map(|digest| ActiveBundleAssetExpectation {
                    digest: digest.to_string(),
                    matching: ActiveBundleAssetDigestMatch::Prefix,
                })
            })
    }

    fn register_active_bundle_asset(
        &self,
        assets: &mut BTreeMap<String, ActiveBundleAssetDescriptor>,
        bundle_id: &BundleId,
        asset_url: &str,
        load_scope: ActiveBundleAssetLoadScope,
        expectation: Option<ActiveBundleAssetExpectation>,
    ) -> Result<()> {
        let parsed_url = Url::parse(asset_url)
            .map_err(|_| Error::Other("Active OTA manifest contains an invalid asset URL".into()))?;
        if parsed_url.scheme() != "ota" {
            return Err(Error::Other(
                "Active OTA manifest contains a non-OTA asset URL".into(),
            ));
        }
        let (asset_bundle_id, relative_path) =
            CacheRelativePath::from_protocol_path(parsed_url.path())?;
        if asset_bundle_id != *bundle_id {
            return Err(Error::Other(
                "Active OTA manifest references another bundle".into(),
            ));
        }

        let asset_key = relative_path.encoded_path().to_string();
        let descriptor = assets.entry(asset_key).or_insert(ActiveBundleAssetDescriptor {
            relative_path,
            load_scope,
            expectation: None,
        });
        descriptor.load_scope = descriptor.load_scope.min(load_scope);
        if let Some(expectation) = expectation {
            match descriptor.expectation.as_ref() {
                Some(existing) if !Self::active_bundle_expectations_agree(existing, &expectation) => {
                    return Err(Error::Other(
                        "Active OTA manifest assigns incompatible digests to one asset".into(),
                    ));
                }
                Some(existing)
                    if existing.matching == ActiveBundleAssetDigestMatch::Exact => {}
                _ => descriptor.expectation = Some(expectation),
            }
        }
        Ok(())
    }

    fn active_bundle_expectations_agree(
        first: &ActiveBundleAssetExpectation,
        second: &ActiveBundleAssetExpectation,
    ) -> bool {
        let first_digest = Self::normalized_digest(&first.digest);
        let second_digest = Self::normalized_digest(&second.digest);
        match (first.matching, second.matching) {
            (ActiveBundleAssetDigestMatch::Exact, ActiveBundleAssetDigestMatch::Exact) => {
                first_digest == second_digest
            }
            (ActiveBundleAssetDigestMatch::Exact, ActiveBundleAssetDigestMatch::Prefix) => {
                first_digest.starts_with(second_digest)
            }
            (ActiveBundleAssetDigestMatch::Prefix, ActiveBundleAssetDigestMatch::Exact) => {
                second_digest.starts_with(first_digest)
            }
            (ActiveBundleAssetDigestMatch::Prefix, ActiveBundleAssetDigestMatch::Prefix) => {
                first_digest == second_digest
            }
        }
    }

    fn measure_active_bundle_asset(
        &self,
        version_dir: &Path,
        relative_path: String,
        descriptor: ActiveBundleAssetDescriptor,
    ) -> Result<ActiveBundleAssetMeasurement> {
        let asset_path = descriptor.relative_path.to_disk_path(version_dir);
        let expected_digest = descriptor
            .expectation
            .as_ref()
            .map(|expectation| expectation.digest.clone());

        if !is_regular_file_contained_in(version_dir, &asset_path) {
            return Ok(ActiveBundleAssetMeasurement {
                relative_path,
                load_scope: descriptor.load_scope,
                expected_digest,
                actual_digest: None,
                status: ActiveBundleAssetMeasurementStatus::Missing,
            });
        }

        let actual_digest = self.compute_sha256(&fs::read(asset_path)?);
        let status = match descriptor.expectation {
            Some(expectation)
                if Self::active_bundle_digest_matches(&actual_digest, &expectation) =>
            {
                ActiveBundleAssetMeasurementStatus::Valid
            }
            Some(_) => ActiveBundleAssetMeasurementStatus::DigestMismatch,
            None => ActiveBundleAssetMeasurementStatus::Unverified,
        };
        Ok(ActiveBundleAssetMeasurement {
            relative_path,
            load_scope: descriptor.load_scope,
            expected_digest,
            actual_digest: Some(actual_digest),
            status,
        })
    }

    fn active_bundle_digest_matches(
        actual_digest: &str,
        expectation: &ActiveBundleAssetExpectation,
    ) -> bool {
        let expected_digest = Self::normalized_digest(&expectation.digest);
        !expected_digest.is_empty()
            && match expectation.matching {
                ActiveBundleAssetDigestMatch::Exact => actual_digest == expected_digest,
                ActiveBundleAssetDigestMatch::Prefix => actual_digest.starts_with(expected_digest),
            }
    }

    fn normalized_digest(digest: &str) -> &str {
        digest.strip_prefix("sha256-").unwrap_or(digest)
    }
    pub async fn prepare_bundle(&self, manifest_url: String) -> Result<BundleUpdateInfo> {
        let _guard = self.acquire_bundle_update_guard()?;
        Ok(self.prepare_bundle_inner(manifest_url).await)
    }

    async fn prepare_bundle_inner(&self, manifest_url: String) -> BundleUpdateInfo {
        let manifest = match self.fetch_bundle_manifest(&manifest_url).await {
            Ok(manifest) => manifest,
            Err(err) => return self.bundle_error_with_fallback(err),
        };

        let bundle_id = match Self::get_bundle_id(&manifest) {
            Ok(bundle_id) => bundle_id,
            Err(err) => return self.bundle_error_with_fallback(err),
        };
        let current_version = self.load_bundle_current_version().ok().flatten();
        let needs_update = current_version.as_deref() != Some(bundle_id.as_str());
        let version_dir = self.get_bundle_version_dir(&bundle_id);

        if !needs_update {
            if let Ok(local_manifest) = self.load_bundle_manifest(&bundle_id) {
                if let Ok(local_manifest) =
                    self.normalize_cached_bundle_manifest(&bundle_id, local_manifest)
                {
                    return BundleUpdateInfo {
                        manifest: Some(local_manifest),
                        base_path: Some(version_dir.to_string_lossy().to_string()),
                        update: Some(false),
                        error: None,
                    };
                }
            }
        }

        match self.download_bundle_assets(&manifest, &manifest_url).await {
            Ok(local_manifest) => {
                let _ = self.save_bundle_current_version(&bundle_id);
                BundleUpdateInfo {
                    manifest: Some(local_manifest),
                    base_path: Some(version_dir.to_string_lossy().to_string()),
                    update: Some(needs_update),
                    error: None,
                }
            }
            Err(err) => self.bundle_error_with_fallback(err),
        }
    }

    fn bundle_error_with_fallback(&self, err: Error) -> BundleUpdateInfo {
        if let Ok(Some(version)) = self.load_bundle_current_version() {
            if let Ok(manifest) = self.load_bundle_manifest(&version) {
                if let Ok(manifest) = self.normalize_cached_bundle_manifest(&version, manifest) {
                    let base_path = self.get_bundle_version_dir(&version);
                    return BundleUpdateInfo {
                        manifest: Some(manifest),
                        base_path: Some(base_path.to_string_lossy().to_string()),
                        update: None,
                        error: Some(err.to_string()),
                    };
                }
            }
        }

        BundleUpdateInfo {
            manifest: None,
            base_path: None,
            update: None,
            error: Some(err.to_string()),
        }
    }

    async fn fetch_bundle_manifest(&self, url: &str) -> Result<ClientBundleManifest> {
        let client = ota_http_client()?;
        let response = send_http_request(&client, url)
            .await?
            .error_for_status()
            .map_err(|error| map_http_error(url, error))?;
        let manifest: ClientBundleManifest = response
            .json()
            .await
            .map_err(|error| map_http_error(url, error))?;
        Ok(manifest)
    }

    async fn download_bundle_assets(
        &self,
        manifest: &ClientBundleManifest,
        manifest_url: &str,
    ) -> Result<ClientBundleManifest> {
        let manifest_url = Url::parse(manifest_url)
            .map_err(|err| Error::Other(format!("Invalid manifest URL: {err}")))?;
        let bundle_id = Self::get_bundle_id(manifest)?;
        let bundle_identity = BundleId::parse(&bundle_id)?;
        let version_dir = self.get_bundle_version_dir(&bundle_id);
        self.validate_bundle_asset_references(manifest, &manifest_url, &version_dir)?;
        if version_dir.exists() {
            fs::remove_dir_all(&version_dir)?;
        }
        fs::create_dir_all(&version_dir)?;

        let mut local_manifest = manifest.clone();
        let mut local_url_by_manifest_url = HashMap::new();
        let mut written_paths = HashSet::new();
        if local_manifest.format.is_none() {
            local_manifest.format = Some(BundleFormat::Esm);
        }

        let entry_url = self.resolve_asset_url(&manifest_url, &manifest.entry_url)?;
        let entry_relative_path = CacheRelativePath::from_remote_asset_url(&entry_url)?;
        let entry_path = entry_relative_path.to_disk_path(&version_dir);
        let entry_bytes = self.download_asset_bytes(&entry_url).await?;
        self.verify_optional_hash(
            entry_bytes.as_slice(),
            Some(&manifest.entry_full_hash),
            manifest.entry_hash.as_deref(),
        )?;
        self.write_unique_asset(&mut written_paths, &entry_path, entry_bytes.as_slice())?;
        let entry_url_string = entry_relative_path.to_ota_url(&bundle_identity);
        local_manifest.entry_url = entry_url_string.clone();
        local_url_by_manifest_url.insert(manifest.entry_url.clone(), entry_url_string.clone());

        for chunk in local_manifest.chunks.iter_mut() {
            if chunk.kind.as_deref() == Some("entry-point") || chunk.url == manifest.entry_url {
                chunk.url = entry_url_string.clone();
                continue;
            }

            let original_chunk_url = chunk.url.clone();
            if let Some(local_url) = local_url_by_manifest_url.get(&original_chunk_url) {
                chunk.url = local_url.clone();
                continue;
            }
            let chunk_url = self.resolve_asset_url(&manifest_url, &original_chunk_url)?;
            let chunk_relative_path = CacheRelativePath::from_remote_asset_url(&chunk_url)?;
            let chunk_path = chunk_relative_path.to_disk_path(&version_dir);
            let chunk_bytes = self.download_asset_bytes(&chunk_url).await?;
            self.verify_required_hash(
                chunk_bytes.as_slice(),
                chunk.full_hash.as_deref(),
                chunk.hash.as_deref(),
            )?;
            self.write_unique_asset(&mut written_paths, &chunk_path, chunk_bytes.as_slice())?;
            chunk.url = chunk_relative_path.to_ota_url(&bundle_identity);
            local_url_by_manifest_url.insert(original_chunk_url, chunk.url.clone());
        }

        if let Some(outputs) = local_manifest.outputs.as_mut() {
            for output in outputs.iter_mut() {
                if let Some(local_url) = local_url_by_manifest_url.get(&output.url) {
                    output.url = local_url.clone();
                    continue;
                }

                let original_output_url = output.url.clone();
                let output_url = self.resolve_asset_url(&manifest_url, &original_output_url)?;
                let output_relative_path = CacheRelativePath::from_remote_asset_url(&output_url)?;
                let output_path = output_relative_path.to_disk_path(&version_dir);
                let output_bytes = self.download_asset_bytes(&output_url).await?;
                self.verify_required_hash(
                    output_bytes.as_slice(),
                    output.full_hash.as_deref(),
                    output.hash.as_deref(),
                )?;
                self.write_unique_asset(&mut written_paths, &output_path, output_bytes.as_slice())?;
                output.url = output_relative_path.to_ota_url(&bundle_identity);
                local_url_by_manifest_url.insert(original_output_url, output.url.clone());
            }
        }

        if let Some(chunk_map) = local_manifest.chunk_map.as_mut() {
            for value in chunk_map.values_mut() {
                if let Some(local_url) = local_url_by_manifest_url.get(value) {
                    *value = local_url.clone();
                    continue;
                }

                let chunk_url = self.resolve_asset_url(&manifest_url, value)?;
                let chunk_relative_path = CacheRelativePath::from_remote_asset_url(&chunk_url)?;
                *value = chunk_relative_path.to_ota_url(&bundle_identity);
            }
        }

        if let Some(css_url) = manifest.css_url.as_ref() {
            if let Some(local_url) = local_url_by_manifest_url.get(css_url) {
                local_manifest.css_url = Some(local_url.clone());
            } else {
                let resolved_css_url = self.resolve_asset_url(&manifest_url, css_url)?;
                let css_relative_path =
                    CacheRelativePath::from_remote_asset_url(&resolved_css_url)?;
                let css_path = css_relative_path.to_disk_path(&version_dir);
                let css_bytes = self.download_asset_bytes(&resolved_css_url).await?;
                self.verify_required_hash(
                    css_bytes.as_slice(),
                    manifest.css_full_hash.as_deref(),
                    manifest.css_hash.as_deref(),
                )?;
                self.write_unique_asset(&mut written_paths, &css_path, css_bytes.as_slice())?;
                local_manifest.css_url = Some(css_relative_path.to_ota_url(&bundle_identity));
            }
        } else {
            local_manifest.css_url = None;
        }

        self.save_bundle_manifest(&bundle_id, &local_manifest)?;
        Ok(local_manifest)
    }

    fn validate_bundle_asset_references(
        &self,
        manifest: &ClientBundleManifest,
        manifest_url: &Url,
        version_dir: &Path,
    ) -> Result<()> {
        let mut path_by_reference = HashMap::new();
        self.validate_bundle_asset_reference(
            manifest_url,
            version_dir,
            &manifest.entry_url,
            &mut path_by_reference,
        )?;
        for chunk in &manifest.chunks {
            if chunk.kind.as_deref() == Some("entry-point") || chunk.url == manifest.entry_url {
                continue;
            }
            self.validate_bundle_asset_reference(
                manifest_url,
                version_dir,
                &chunk.url,
                &mut path_by_reference,
            )?;
        }
        if let Some(outputs) = manifest.outputs.as_ref() {
            for output in outputs {
                self.validate_bundle_asset_reference(
                    manifest_url,
                    version_dir,
                    &output.url,
                    &mut path_by_reference,
                )?;
            }
        }
        if let Some(chunk_map) = manifest.chunk_map.as_ref() {
            for value in chunk_map.values() {
                self.validate_bundle_asset_reference(
                    manifest_url,
                    version_dir,
                    value,
                    &mut path_by_reference,
                )?;
            }
        }
        if let Some(css_url) = manifest.css_url.as_ref() {
            self.validate_bundle_asset_reference(
                manifest_url,
                version_dir,
                css_url,
                &mut path_by_reference,
            )?;
        }
        Ok(())
    }

    fn validate_bundle_asset_reference(
        &self,
        manifest_url: &Url,
        version_dir: &Path,
        asset_url: &str,
        path_by_reference: &mut HashMap<PathBuf, String>,
    ) -> Result<()> {
        let resolved_url = self.resolve_asset_url(manifest_url, asset_url)?;
        let local_path = self.resolve_asset_local_path(version_dir, &resolved_url)?;
        if let Some(previous_asset_url) = path_by_reference.get(&local_path) {
            if previous_asset_url != asset_url {
                // Producers MUST rewrite every asset URL to the same absolute form
                // (`withAbsoluteAssetUrls` in @inkibra/build-pack). A manifest that
                // rewrites `entryUrl` but leaves `outputs[]` relative lands here.
                return Err(Error::Other(format!(
                    "Duplicate OTA asset cache path {}: {previous_asset_url} and {asset_url} are different URL strings for one cache path",
                    local_path.display()
                )));
            }
            return Ok(());
        }
        path_by_reference.insert(local_path, asset_url.to_string());
        Ok(())
    }

    fn normalize_cached_bundle_manifest(
        &self,
        version: &str,
        mut manifest: ClientBundleManifest,
    ) -> Result<ClientBundleManifest> {
        let version_dir = self.get_bundle_version_dir(version);
        if !version_dir.exists() {
            return Err(Error::MissingConfig("Bundle directory not found".into()));
        }

        manifest.entry_url =
            self.normalize_cached_asset_path(&version_dir, &manifest.entry_url, "entry")?;

        for chunk in manifest.chunks.iter_mut() {
            chunk.url = self.normalize_cached_asset_path(&version_dir, &chunk.url, "chunk")?;
        }

        if let Some(chunk_map) = manifest.chunk_map.as_mut() {
            for value in chunk_map.values_mut() {
                *value = self.normalize_cached_asset_path(&version_dir, value, "chunk map")?;
            }
        }

        if let Some(css_url) = manifest.css_url.as_mut() {
            *css_url = self.normalize_cached_asset_path(&version_dir, css_url, "css")?;
        }

        Ok(manifest)
    }

    fn normalize_cached_asset_path(
        &self,
        version_dir: &Path,
        asset_path: &str,
        asset_kind: &str,
    ) -> Result<String> {
        let path = PathBuf::from(asset_path);
        if !path.is_absolute()
            && path
                .components()
                .any(|component| matches!(component, std::path::Component::ParentDir))
        {
            return Err(Error::Other(format!(
                "Cached {asset_kind} asset is outside the bundle cache"
            )));
        }

        let local_path = if path.is_absolute() {
            path
        } else {
            version_dir.join(path)
        };

        let canonical_version_dir = fs::canonicalize(version_dir)?;
        let canonical_local_path = fs::canonicalize(local_path).map_err(|_| {
            Error::MissingConfig(format!("Cached {asset_kind} asset not found"))
        })?;

        if !canonical_local_path.starts_with(&canonical_version_dir) {
            return Err(Error::Other(format!(
                "Cached {asset_kind} asset is outside the bundle cache"
            )));
        }

        Ok(canonical_local_path.to_string_lossy().to_string())
    }

    fn resolve_asset_url(&self, manifest_url: &Url, asset_url: &str) -> Result<Url> {
        CacheRelativePath::validate_asset_reference(asset_url)?;
        manifest_url
            .join(asset_url)
            .map_err(|err| Error::Other(format!("Invalid asset URL: {err}")))
    }

    fn resolve_asset_local_path(&self, version_dir: &Path, asset_url: &Url) -> Result<PathBuf> {
        Ok(CacheRelativePath::from_remote_asset_url(asset_url)?.to_disk_path(version_dir))
    }

    async fn download_asset_bytes(&self, url: &Url) -> Result<Vec<u8>> {
        let client = ota_http_client()?;
        let url_string = url.to_string();
        let response = send_http_request(&client, &url_string)
            .await?
            .error_for_status()
            .map_err(|error| map_http_error(&url_string, error))?;
        Ok(response
            .bytes()
            .await
            .map_err(|error| map_http_error(&url_string, error))?
            .to_vec())
    }

    fn write_asset(&self, path: &Path, bytes: &[u8]) -> Result<()> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(path, bytes)?;
        Ok(())
    }
    fn write_unique_asset(
        &self,
        written_paths: &mut HashSet<PathBuf>,
        path: &Path,
        bytes: &[u8],
    ) -> Result<()> {
        let path = path.to_path_buf();
        if !written_paths.insert(path.clone()) {
            return Err(Error::Other(format!(
                "Duplicate OTA asset cache path {} written twice in one bundle",
                path.display()
            )));
        }
        self.write_asset(&path, bytes)
    }

    fn verify_required_hash(
        &self,
        bytes: &[u8],
        full_hash: Option<&str>,
        short_hash: Option<&str>,
    ) -> Result<()> {
        if full_hash.is_none() && short_hash.is_none() {
            return Err(Error::MissingConfig("OTA asset hash is required".into()));
        }
        self.verify_optional_hash(bytes, full_hash, short_hash)
    }

    fn verify_optional_hash(
        &self,
        bytes: &[u8],
        full_hash: Option<&str>,
        short_hash: Option<&str>,
    ) -> Result<()> {
        if let Some(full) = full_hash {
            return self.verify_hash_exact(bytes, full);
        }
        if let Some(short) = short_hash {
            return self.verify_hash_prefix(bytes, short);
        }
        Ok(())
    }

    fn verify_hash_exact(&self, bytes: &[u8], expected_hash: &str) -> Result<()> {
        let normalized = expected_hash
            .strip_prefix("sha256-")
            .unwrap_or(expected_hash);
        if normalized.is_empty() {
            return Err(Error::HashVerificationFailed);
        }
        let hash = self.compute_sha256(bytes);
        if hash != normalized {
            return Err(Error::HashVerificationFailed);
        }
        Ok(())
    }

    fn verify_hash_prefix(&self, bytes: &[u8], expected_hash: &str) -> Result<()> {
        let normalized = expected_hash
            .strip_prefix("sha256-")
            .unwrap_or(expected_hash);
        if normalized.is_empty() {
            return Err(Error::HashVerificationFailed);
        }
        let hash = self.compute_sha256(bytes);
        if !hash.starts_with(normalized) {
            return Err(Error::HashVerificationFailed);
        }
        Ok(())
    }

    fn compute_sha256(&self, bytes: &[u8]) -> String {
        use sha2::{Digest, Sha256};
        let mut hasher = Sha256::new();
        hasher.update(bytes);
        hex::encode(hasher.finalize())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serves_delivered_stylesheet_fonts_with_font_types() {
        for (file, expected) in [
            ("dist/inkibra-site/fonts/timeless/TimelessSans-SansRegular.woff2", "font/woff2"),
            ("fonts/a.woff", "font/woff"),
            ("fonts/a.ttf", "font/ttf"),
            ("fonts/a.otf", "font/otf"),
            ("dist/app/app.client.0a1b2c3d.css", "text/css; charset=utf-8"),
        ] {
            assert_eq!(content_type_for_path(Path::new(file)), Some(expected), "{file}");
        }
        assert_eq!(content_type_for_path(Path::new("fonts/a.exe")), None);
    }
}
