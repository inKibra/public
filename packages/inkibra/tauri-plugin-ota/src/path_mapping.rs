use reqwest::Url;
use std::path::{Component, Path, PathBuf};

use crate::{Error, Result};

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct BundleId(String);

impl BundleId {
    pub(crate) fn parse(value: &str) -> Result<Self> {
        let hash = value.strip_prefix("sha256-").unwrap_or(value);
        if hash.len() != 64 || !hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(Error::Other("Invalid OTA bundle identity".to_string()));
        }
        Ok(Self(hash.to_ascii_lowercase()))
    }

    #[allow(dead_code)]
    pub(crate) fn as_str(&self) -> &str {
        &self.0
    }

    pub(crate) fn into_string(self) -> String {
        self.0
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct CacheRelativePath {
    encoded: String,
    components: Vec<String>,
}

impl CacheRelativePath {
    pub(crate) fn from_remote_asset_url(asset_url: &Url) -> Result<Self> {
        Self::parse_path(asset_url.path())
    }

    pub(crate) fn from_cache_relative_path(path: &Path) -> Result<Self> {
        let mut path_string = String::new();
        for component in path.components() {
            let Component::Normal(segment) = component else {
                return Err(Error::Other("Invalid cache-relative asset path".into()));
            };
            let segment = segment
                .to_str()
                .ok_or_else(|| Error::Other("Asset path must be valid UTF-8".into()))?;
            if !path_string.is_empty() {
                path_string.push('/');
            }
            path_string.push_str(segment);
        }
        Self::parse_path(&path_string)
    }

    pub(crate) fn validate_asset_reference(asset_reference: &str) -> Result<()> {
        let path = extract_asset_reference_path(asset_reference)?;
        Self::parse_path(path).map(|_| ())
    }

    #[allow(dead_code)]
    pub(crate) fn from_protocol_path(path: &str) -> Result<(BundleId, Self)> {
        let normalized_path = path.strip_prefix('/').unwrap_or(path);
        let (bundle_id, relative_path) = normalized_path.split_once('/').ok_or_else(|| {
            Error::MissingConfig("OTA protocol path must include bundle id and asset path".into())
        })?;
        if relative_path.starts_with('/') {
            return Err(Error::Other(
                "Invalid empty OTA protocol path segment".into(),
            ));
        }
        Ok((
            BundleId::parse(bundle_id)?,
            Self::parse_path(relative_path)?,
        ))
    }

    pub(crate) fn encoded_path(&self) -> &str {
        &self.encoded
    }

    pub(crate) fn to_disk_path(&self, version_dir: &Path) -> PathBuf {
        let mut path = version_dir.to_path_buf();
        for component in &self.components {
            path.push(component);
        }
        path
    }

    #[allow(dead_code)]
    pub(crate) fn to_ota_url(&self, bundle_id: &BundleId) -> String {
        format!("ota://localhost/{}/{}", bundle_id.as_str(), self.encoded)
    }

    fn parse_path(path: &str) -> Result<Self> {
        let relative_path = path.strip_prefix('/').unwrap_or(path);
        if relative_path.is_empty() {
            return Err(Error::MissingConfig("Asset path is empty".into()));
        }

        let mut encoded_components = Vec::new();
        let mut components = Vec::new();
        for raw_segment in relative_path.split('/') {
            let decoded_segment = decode_segment(raw_segment)?;
            validate_segment(&decoded_segment)?;
            encoded_components.push(encode_segment(&decoded_segment));
            components.push(decoded_segment);
        }

        Ok(Self {
            encoded: encoded_components.join("/"),
            components,
        })
    }
}

fn extract_asset_reference_path(asset_reference: &str) -> Result<&str> {
    let without_fragment = asset_reference
        .split_once('#')
        .map_or(asset_reference, |(path, _)| path);
    let path = without_fragment
        .split_once('?')
        .map_or(without_fragment, |(path, _)| path);
    if path.is_empty() {
        return Err(Error::MissingConfig("Asset path is empty".into()));
    }
    if path.contains('\\') {
        return Err(Error::Other("Invalid asset path separator".into()));
    }
    if path.starts_with("//") {
        return Err(Error::Other(
            "Protocol-relative OTA asset URLs are not allowed".into(),
        ));
    }
    if let Some(scheme_index) = path.find("://") {
        let after_authority = &path[scheme_index + 3..];
        let Some(path_start) = after_authority.find('/') else {
            return Err(Error::MissingConfig("Asset path is empty".into()));
        };
        return Ok(&after_authority[path_start..]);
    }
    Ok(path)
}

fn decode_segment(segment: &str) -> Result<String> {
    if segment.is_empty() {
        return Err(Error::Other("Invalid empty asset path segment".into()));
    }

    let bytes = segment.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' => {
                if index + 2 >= bytes.len() {
                    return Err(Error::Other("Invalid percent-encoded asset path".into()));
                }
                let high = decode_hex(bytes[index + 1])?;
                let low = decode_hex(bytes[index + 2])?;
                let byte = (high << 4) | low;
                if matches!(byte, b'/' | b'\\') {
                    return Err(Error::Other("Invalid encoded asset path separator".into()));
                }
                decoded.push(byte);
                index += 3;
            }
            b'\\' => {
                return Err(Error::Other("Invalid asset path separator".into()));
            }
            byte => {
                decoded.push(byte);
                index += 1;
            }
        }
    }

    let decoded = String::from_utf8(decoded)
        .map_err(|_| Error::Other("Asset path must be valid UTF-8".into()))?;
    if decoded.contains('%') {
        return Err(Error::Other("Invalid double-encoded asset path".into()));
    }
    Ok(decoded)
}

fn decode_hex(byte: u8) -> Result<u8> {
    match byte {
        b'0'..=b'9' => Ok(byte - b'0'),
        b'a'..=b'f' => Ok(byte - b'a' + 10),
        b'A'..=b'F' => Ok(byte - b'A' + 10),
        _ => Err(Error::Other("Invalid percent-encoded asset path".into())),
    }
}

fn validate_segment(segment: &str) -> Result<()> {
    if segment.is_empty()
        || segment == "."
        || segment == ".."
        || segment.contains('/')
        || segment.contains('\\')
        || segment.contains(':')
        || segment.chars().any(|character| character.is_control())
    {
        return Err(Error::Other("Invalid asset path segment".into()));
    }
    Ok(())
}

fn encode_segment(segment: &str) -> String {
    let mut encoded = String::with_capacity(segment.len());
    for byte in segment.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                encoded.push(byte as char);
            }
            _ => {
                const HEX: &[u8; 16] = b"0123456789ABCDEF";
                encoded.push('%');
                encoded.push(HEX[(byte >> 4) as usize] as char);
                encoded.push(HEX[(byte & 0x0F) as usize] as char);
            }
        }
    }
    encoded
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bundle_id() -> BundleId {
        BundleId::parse("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef").unwrap()
    }

    #[test]
    fn bundle_id_accepts_uppercase_and_optional_prefix() {
        let parsed = BundleId::parse(
            "sha256-0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF",
        )
        .unwrap();
        assert_eq!(
            parsed.as_str(),
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
        );
    }

    #[test]
    fn bundle_id_rejects_invalid_values() {
        for value in [
            "",
            "sha256-abc",
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdeg",
            "00123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        ] {
            assert!(BundleId::parse(value).is_err(), "accepted {value}");
        }
    }

    #[test]
    fn remote_asset_path_maps_nested_chunk_under_version_dir() {
        let url = Url::parse("https://example.com/dist/chunks/app.bundle.client.js").unwrap();
        let relative_path = CacheRelativePath::from_remote_asset_url(&url).unwrap();
        assert_eq!(
            relative_path.to_disk_path(Path::new("/cache/ota/bundle")),
            Path::new("/cache/ota/bundle/dist/chunks/app.bundle.client.js")
        );
        assert_eq!(
            relative_path.to_ota_url(&bundle_id()),
            "ota://localhost/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/dist/chunks/app.bundle.client.js"
        );
    }

    #[test]
    fn remote_asset_path_accepts_wasm_assets() {
        let url = Url::parse("https://example.com/dist/assets/tiktoken_bg.wasm").unwrap();
        let relative_path = CacheRelativePath::from_remote_asset_url(&url).unwrap();
        assert_eq!(
            relative_path.to_disk_path(Path::new("/cache/ota/bundle")),
            Path::new("/cache/ota/bundle/dist/assets/tiktoken_bg.wasm")
        );
    }

    #[test]
    fn protocol_path_round_trips_bundle_and_relative_path() {
        let (parsed_bundle_id, relative_path) = CacheRelativePath::from_protocol_path(
            "/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/dist/chunks/app.js",
        )
        .unwrap();
        assert_eq!(parsed_bundle_id, bundle_id());
        assert_eq!(
            relative_path.to_disk_path(Path::new("/cache/ota/bundle")),
            Path::new("/cache/ota/bundle/dist/chunks/app.js")
        );
    }

    #[test]
    fn protocol_path_rejects_empty_relative_segments() {
        assert!(CacheRelativePath::from_protocol_path(
            "/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef//chunks/app.js",
        )
        .is_err());
    }

    #[test]
    fn asset_reference_rejects_traversal_and_ambiguous_paths() {
        for path in [
            "https://example.com/dist/../secret.js",
            "https://example.com/dist/%2e%2e/secret.js",
            "https://example.com/dist/%252e%252e/secret.js",
            "https://example.com/dist//secret.js",
            "https://example.com/dist/%2Fsecret.js",
            "https://example.com/dist/%5Csecret.js",
            "https://example.com/dist/C:%5Csecret.js",
            "https://example.com\\@evil.test/dist/secret.js",
            "https://example.com/dist/%00secret.js",
            "https://example.com/dist/%ZZsecret.js",
            "/dist/../secret.js",
            "dist/%2e%2e/secret.js",
        ] {
            assert!(
                CacheRelativePath::validate_asset_reference(path).is_err(),
                "accepted {path}"
            );
        }
    }
}
