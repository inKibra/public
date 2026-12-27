// Copyright 2026 Deno Land Inc. Apache-2.0 license.

//! Object store operations on the node (`objects`, design:
//! object-stores-on-the-node). A cell or the app process sends an object
//! store request unsigned (`cell/object-store.ts`); the executor host checks
//! the grant, the endpoint and the gate, resolves the store's settings with
//! its credentials, and hands them here. The credentials go no further than
//! the node.
//!
//! - An S3-compatible store (R2, S3, MinIO): the node signs the request
//!   (SigV4, as the process used to) and sends it. Keys, headers and
//!   answers are S3's own, untouched, so the objects are the ones any S3
//!   client reaches.
//! - A `gs://` store: Cloud Storage's own API with the node's identity
//!   (Application Default Credentials), the request carried out as the
//!   same S3 operation and answered in S3's shape.
//!
//! `?presign` (S3 only): a URL signed for one object and a short time, for a
//! container that fetches a pack itself.

use anyhow::{anyhow, bail, Context as _};
use bytes::Bytes;
use hmac::{Hmac, Mac};
use object_store::{path::Path, ObjectStore as _};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

type Answer = (u16, Vec<(String, String)>, Bytes);

/// One operation on `store` (its settings as the host resolved them).
pub async fn handle(
    store: &Value,
    method: &str,
    path: &str,
    headers: Vec<(String, String)>,
    body: Bytes,
) -> anyhow::Result<Answer> {
    let field = |name: &str| {
        store
            .get(name)
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("the object store's settings lack {name}"))
    };
    let endpoint = field("endpoint")?;
    let bucket = field("bucket")?;
    let (key, query) = split_path(path)?;
    if endpoint.starts_with("gs://") {
        return gcs(bucket, method, key, query, &headers, body).await;
    }
    let settings = S3 {
        endpoint,
        bucket,
        region: store
            .get("region")
            .and_then(Value::as_str)
            .unwrap_or("us-east-1"),
        key: field("accessKeyId")?,
        secret: field("secretAccessKey")?,
        connect_to: store
            .get("connectTo")
            .and_then(Value::as_str)
            .map(|at| at.parse::<std::net::SocketAddr>())
            .transpose()
            .context("the object store's connectTo")?,
    };
    if query
        .split('&')
        .any(|pair| pair == "presign" || pair.starts_with("presign="))
    {
        let params: HashMap<&str, &str> = query
            .split('&')
            .filter_map(|pair| pair.split_once('='))
            .collect();
        let signed_method = params.get("method").copied().unwrap_or("GET");
        anyhow::ensure!(
            matches!(signed_method, "GET" | "PUT" | "HEAD" | "DELETE"),
            "presign: method {signed_method}"
        );
        let ttl: u64 = params
            .get("ttl")
            .and_then(|t| t.parse().ok())
            .unwrap_or(300);
        let at = params.get("endpoint").map(|e| percent_decode(e));
        let url = settings.presign(
            at.as_deref(),
            signed_method,
            key,
            ttl.clamp(1, 604_800),
            chrono::Utc::now(),
        );
        return Ok((
            200,
            vec![("content-type".into(), "text/plain".into())],
            Bytes::from(url),
        ));
    }
    settings.send(method, key, query, &headers, body).await
}

/// `/<key>?<query>` as the process sent it: the key S3-encoded (its `/`
/// kept), the query canonical. A `.` or `..` segment is refused: a URL
/// library would resolve it, out of the bucket.
fn split_path(path: &str) -> anyhow::Result<(&str, &str)> {
    let (key, query) = path.split_once('?').unwrap_or((path, ""));
    let key = key.strip_prefix('/').unwrap_or(key);
    for segment in key.split('/') {
        let decoded = percent_decode(segment);
        anyhow::ensure!(
            decoded != "." && decoded != "..",
            "object key segment {segment:?} is refused"
        );
    }
    Ok((key, query))
}

fn percent_decode(text: &str) -> String {
    percent_encoding::percent_decode_str(text)
        .decode_utf8_lossy()
        .into_owned()
}

// ---- S3: the node signs -------------------------------------------------------

struct S3<'a> {
    endpoint: &'a str,
    bucket: &'a str,
    region: &'a str,
    key: &'a str,
    secret: &'a str,
    /// The address the host checked the endpoint's name resolves to
    /// (`egress::destination`): the request connects there, so a name that
    /// resolves elsewhere by then (a metadata server) is never reached.
    connect_to: Option<std::net::SocketAddr>,
}

/// What a process may set on an S3 request: the object's own headers and
/// the request's conditions. Nothing else it sends is signed or sent.
fn passes(name: &str) -> bool {
    matches!(
        name,
        "content-type" | "range" | "if-match" | "if-none-match" | "content-md5"
    ) || name.starts_with("x-amz-meta-")
}

/// What an S3 answer carries back to the process.
fn returns(name: &str) -> bool {
    matches!(
        name,
        "etag" | "content-length" | "content-type" | "content-range" | "last-modified"
    ) || name.starts_with("x-amz-meta-")
}

/// A client that connects `host` to `at` and nowhere else, one per pair.
fn pinned(host: &str, at: std::net::SocketAddr) -> reqwest::Client {
    static CLIENTS: OnceLock<
        std::sync::Mutex<HashMap<(String, std::net::SocketAddr), reqwest::Client>>,
    > = OnceLock::new();
    let clients = CLIENTS.get_or_init(Default::default);
    let mut clients = clients
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    clients
        .entry((host.to_string(), at))
        .or_insert_with(|| {
            reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .resolve(host, at)
                .build()
                .expect("an HTTP client")
        })
        .clone()
}

fn http() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("an HTTP client")
    })
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
fn sha256(data: &[u8]) -> String {
    hex(&Sha256::digest(data))
}
fn hmac(key: &[u8], data: &str) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("any key length");
    mac.update(data.as_bytes());
    mac.finalize().into_bytes().to_vec()
}

impl S3<'_> {
    fn origin_and_path(&self, endpoint: &str, key: &str) -> anyhow::Result<(String, String)> {
        let url = url::Url::parse(endpoint)
            .with_context(|| format!("object store endpoint {endpoint:?}"))?;
        let origin = url.origin().ascii_serialization();
        let base = url.path().trim_end_matches('/');
        let path = if key.is_empty() {
            format!("{base}/{}", self.bucket)
        } else {
            format!("{base}/{}/{key}", self.bucket)
        };
        Ok((origin, path))
    }

    fn signing_key(&self, day: &str) -> Vec<u8> {
        let mut key = hmac(format!("AWS4{}", self.secret).as_bytes(), day);
        for part in [self.region, "s3", "aws4_request"] {
            key = hmac(&key, part);
        }
        key
    }

    /// Signs and sends, as `cell/object-store.ts` did in the process.
    async fn send(
        &self,
        method: &str,
        key: &str,
        query: &str,
        headers: &[(String, String)],
        body: Bytes,
    ) -> anyhow::Result<Answer> {
        let (origin, path) = self.origin_and_path(self.endpoint, key)?;
        let host = url::Url::parse(self.endpoint)?.host_str().map(|h| {
            match url::Url::parse(self.endpoint).ok().and_then(|u| u.port()) {
                Some(port) => format!("{h}:{port}"),
                None => h.to_string(),
            }
        });
        let host =
            host.ok_or_else(|| anyhow!("object store endpoint {} has no host", self.endpoint))?;
        let now = chrono::Utc::now();
        let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
        let day = &amz_date[..8];
        let payload = sha256(&body);
        let mut signed: Vec<(String, String)> = headers
            .iter()
            .map(|(n, v)| (n.to_ascii_lowercase(), v.trim().to_string()))
            .filter(|(n, _)| passes(n))
            .collect();
        signed.push(("host".into(), host));
        signed.push(("x-amz-content-sha256".into(), payload.clone()));
        signed.push(("x-amz-date".into(), amz_date.clone()));
        signed.sort();
        let names = signed
            .iter()
            .map(|(n, _)| n.as_str())
            .collect::<Vec<_>>()
            .join(";");
        let canonical = format!(
            "{method}\n{path}\n{query}\n{}\n\n{names}\n{payload}",
            signed
                .iter()
                .map(|(n, v)| format!("{n}:{v}"))
                .collect::<Vec<_>>()
                .join("\n")
        );
        let scope = format!("{day}/{}/s3/aws4_request", self.region);
        let to_sign = format!(
            "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
            sha256(canonical.as_bytes())
        );
        let signature = hex(&hmac(&self.signing_key(day), &to_sign));
        let url = if query.is_empty() {
            format!("{origin}{path}")
        } else {
            format!("{origin}{path}?{query}")
        };
        let client = match (self.connect_to, url::Url::parse(self.endpoint)?.host_str()) {
            (Some(at), Some(name)) => pinned(name, at),
            _ => http().clone(),
        };
        let mut request = client.request(reqwest::Method::from_bytes(method.as_bytes())?, url);
        for (name, value) in &signed {
            if name != "host" {
                request = request.header(name, value);
            }
        }
        // The object's own bytes and strong ETag (R2 gzips for a client that
        // accepts it); sent unsigned, as Google's front end rewrites it.
        if matches!(method, "GET" | "HEAD") {
            request = request.header("accept-encoding", "identity");
        }
        request = request.header("authorization", format!("AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={names}, Signature={signature}", self.key));
        // AWS S3 rejects empty PUTs and POSTs (e.g. 0-byte Artifacts pack markers and POST ?uploads= multipart init) with 411 MissingContentLength unless Content-Length is explicit.
        if matches!(method, "PUT" | "POST") {
            request = request.header(reqwest::header::CONTENT_LENGTH, body.len());
        }
        let response = request
            .body(body)
            .send()
            .await
            .context("object store request")?;
        let status = response.status().as_u16();
        let back = response
            .headers()
            .iter()
            .filter(|(n, _)| returns(n.as_str()))
            .filter_map(|(n, v)| {
                v.to_str()
                    .ok()
                    .map(|v| (n.as_str().to_string(), v.to_string()))
            })
            .collect();
        Ok((
            status,
            back,
            response.bytes().await.context("object store answer")?,
        ))
    }

    /// A URL signed for one object (query authentication, unsigned payload),
    /// at `endpoint` (the container's, when it reaches the store elsewhere).
    fn presign(
        &self,
        endpoint: Option<&str>,
        method: &str,
        key: &str,
        ttl: u64,
        now: chrono::DateTime<chrono::Utc>,
    ) -> String {
        let endpoint = endpoint.unwrap_or(self.endpoint);
        let Ok((origin, path)) = self.origin_and_path(endpoint, key) else {
            return String::new();
        };
        let host = origin.split("://").nth(1).unwrap_or_default().to_string();
        let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
        let day = &amz_date[..8];
        let scope = format!("{day}/{}/s3/aws4_request", self.region);
        let enc = |v: &str| percent_encoding::utf8_percent_encode(v, QUERY).to_string();
        let mut query = [
            ("X-Amz-Algorithm", "AWS4-HMAC-SHA256".to_string()),
            ("X-Amz-Credential", format!("{}/{scope}", self.key)),
            ("X-Amz-Date", amz_date.clone()),
            ("X-Amz-Expires", ttl.to_string()),
            ("X-Amz-SignedHeaders", "host".to_string()),
        ];
        query.sort_by(|a, b| a.0.cmp(b.0));
        let canonical_query = query
            .iter()
            .map(|(n, v)| format!("{}={}", enc(n), enc(v)))
            .collect::<Vec<_>>()
            .join("&");
        let canonical =
            format!("{method}\n{path}\n{canonical_query}\nhost:{host}\n\nhost\nUNSIGNED-PAYLOAD");
        let to_sign = format!(
            "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
            sha256(canonical.as_bytes())
        );
        let signature = hex(&hmac(&self.signing_key(day), &to_sign));
        format!("{origin}{path}?{canonical_query}&X-Amz-Signature={signature}")
    }
}

/// RFC 3986's unreserved characters stay; everything else is encoded.
const QUERY: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

// ---- Cloud Storage: the node's own identity --------------------------------------

fn gcs_store(bucket: &str) -> anyhow::Result<Arc<dyn object_store::ObjectStore>> {
    static STORES: OnceLock<Mutex<HashMap<String, Arc<dyn object_store::ObjectStore>>>> =
        OnceLock::new();
    let stores = STORES.get_or_init(Default::default);
    if let Some(store) = stores.lock().unwrap().get(bucket) {
        return Ok(store.clone());
    }
    let store: Arc<dyn object_store::ObjectStore> = Arc::new(
        object_store::gcp::GoogleCloudStorageBuilder::from_env()
            .with_bucket_name(bucket)
            .build()
            .context("open the object store (Cloud Storage)")?,
    );
    stores
        .lock()
        .unwrap()
        .insert(bucket.to_string(), store.clone());
    Ok(store)
}

fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(n, _)| n.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
}

fn quoted(etag: Option<&str>) -> String {
    format!("\"{}\"", etag.unwrap_or_default().trim_matches('"'))
}

fn object_headers(
    meta: &object_store::ObjectMeta,
    attributes: &object_store::Attributes,
) -> Vec<(String, String)> {
    let mut headers = vec![
        ("etag".to_string(), quoted(meta.e_tag.as_deref())),
        (
            "last-modified".to_string(),
            meta.last_modified
                .format("%a, %d %b %Y %H:%M:%S GMT")
                .to_string(),
        ),
    ];
    for (attribute, value) in attributes {
        match attribute {
            object_store::Attribute::ContentType => {
                headers.push(("content-type".into(), value.to_string()))
            }
            object_store::Attribute::Metadata(name) => {
                headers.push((format!("x-amz-meta-{name}"), value.to_string()))
            }
            _ => {}
        }
    }
    headers
}

fn xml_escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// The same S3 operation, on Cloud Storage. A key is the raw key (decoded
/// from the process's S3 encoding); a listed one is given back the same way.
async fn gcs(
    bucket: &str,
    method: &str,
    key: &str,
    query: &str,
    headers: &[(String, String)],
    body: Bytes,
) -> anyhow::Result<Answer> {
    use object_store::{
        Attribute, Attributes, GetOptions, GetRange, PutMode, PutOptions, PutPayload, UpdateVersion,
    };
    // S3 tells a part from an object, and an abort from a deletion, by the
    // query alone: carried out without it, a part would replace the whole
    // object and an abort would delete it.
    let multipart = query.split('&').any(|pair| {
        matches!(
            pair.split('=').next(),
            Some("uploads" | "uploadId" | "partNumber")
        )
    });
    if multipart {
        bail!("a gs:// store takes no multipart uploads: put the object whole");
    }
    let store = gcs_store(bucket)?;
    let raw = percent_decode(key);
    let path = Path::from(raw.as_str());
    let params: HashMap<String, String> = query
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .map(|(n, v)| (n.to_string(), percent_decode(v)))
        .collect();
    if query
        .split('&')
        .any(|pair| pair == "presign" || pair.starts_with("presign="))
    {
        bail!("a gs:// store presigns no URLs: its packs are moved by the node (attached)");
    }
    let not_found = || Ok((404, Vec::new(), Bytes::new()));
    match (method, key.is_empty()) {
        ("GET", true) => {
            // ListObjectsV2: a string prefix (Cloud Storage's own listing is by
            // path), listed from its directory and filtered, the cursor the last key.
            let prefix = params.get("prefix").cloned().unwrap_or_default();
            let limit: usize = params
                .get("max-keys")
                .and_then(|n| n.parse().ok())
                .unwrap_or(1000)
                .clamp(1, 1000);
            let after = params.get("continuation-token").cloned();
            let dir = prefix.rfind('/').map(|at| &prefix[..at]).unwrap_or("");
            let dir = if dir.is_empty() {
                None
            } else {
                Some(Path::from(dir))
            };
            let mut listed = match &after {
                Some(after) => store.list_with_offset(dir.as_ref(), &Path::from(after.as_str())),
                None => store.list(dir.as_ref()),
            };
            let mut objects = Vec::new();
            let mut truncated = false;
            use futures_util::StreamExt as _;
            while let Some(meta) = listed.next().await {
                let meta = meta.context("list")?;
                let name = meta
                    .location
                    .parts()
                    .map(|part| percent_decode(part.as_ref()))
                    .collect::<Vec<_>>()
                    .join("/");
                if !name.starts_with(&prefix) {
                    continue;
                }
                if objects.len() == limit {
                    truncated = true;
                    break;
                }
                objects.push((name, meta));
            }
            let mut xml =
                String::from("<?xml version=\"1.0\" encoding=\"UTF-8\"?><ListBucketResult>");
            for (name, meta) in &objects {
                xml.push_str(&format!(
                    "<Contents><Key>{}</Key><LastModified>{}</LastModified><ETag>{}</ETag><Size>{}</Size></Contents>",
                    xml_escape(name),
                    meta.last_modified.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                    xml_escape(&quoted(meta.e_tag.as_deref())),
                    meta.size
                ));
            }
            xml.push_str(&format!("<IsTruncated>{truncated}</IsTruncated>"));
            if truncated {
                if let Some((last, _)) = objects.last() {
                    xml.push_str(&format!(
                        "<NextContinuationToken>{}</NextContinuationToken>",
                        xml_escape(last)
                    ));
                }
            }
            xml.push_str("</ListBucketResult>");
            Ok((
                200,
                vec![("content-type".into(), "application/xml".into())],
                Bytes::from(xml),
            ))
        }
        ("HEAD", false) | ("GET", false) => {
            let mut options = GetOptions {
                head: method == "HEAD",
                ..Default::default()
            };
            let mut ranged = false;
            if let Some(range) = header(headers, "range").and_then(|r| r.strip_prefix("bytes=")) {
                ranged = true;
                options.range = Some(match range.split_once('-') {
                    Some(("", suffix)) => GetRange::Suffix(suffix.parse()?),
                    Some((start, "")) => GetRange::Offset(start.parse()?),
                    Some((start, end)) => {
                        GetRange::Bounded(start.parse()?..end.parse::<u64>()? + 1)
                    }
                    None => bail!("range {range:?}"),
                });
            }
            match store.get_opts(&path, options).await {
                Ok(result) => {
                    let mut out = object_headers(&result.meta, &result.attributes);
                    let range = result.range.clone();
                    let size = result.meta.size;
                    if method == "HEAD" {
                        out.push(("content-length".into(), size.to_string()));
                        return Ok((200, out, Bytes::new()));
                    }
                    let bytes = result.bytes().await.context("get")?;
                    out.push(("content-length".into(), bytes.len().to_string()));
                    if ranged {
                        out.push((
                            "content-range".into(),
                            format!(
                                "bytes {}-{}/{size}",
                                range.start,
                                range.end.saturating_sub(1)
                            ),
                        ));
                        return Ok((206, out, bytes));
                    }
                    Ok((200, out, bytes))
                }
                Err(object_store::Error::NotFound { .. }) => not_found(),
                Err(error)
                    if error.to_string().contains("416")
                        || error.to_string().contains("not satisfiable") =>
                {
                    Ok((416, Vec::new(), Bytes::new()))
                }
                Err(error) => Err(anyhow!(error).context(format!("get {raw}"))),
            }
        }
        ("PUT", false) => {
            let mut attributes = Attributes::new();
            for (name, value) in headers {
                let name = name.to_ascii_lowercase();
                if name == "content-type" {
                    attributes.insert(Attribute::ContentType, value.clone().into());
                } else if let Some(meta) = name.strip_prefix("x-amz-meta-") {
                    attributes.insert(
                        Attribute::Metadata(meta.to_string().into()),
                        value.clone().into(),
                    );
                }
            }
            let mode = if header(headers, "if-none-match") == Some("*") {
                PutMode::Create
            } else if let Some(etag) = header(headers, "if-match") {
                // Cloud Storage conditions on the generation; the ETag names it.
                let current = match store.head(&path).await {
                    Ok(meta) => meta,
                    Err(object_store::Error::NotFound { .. }) => {
                        return Ok((412, Vec::new(), Bytes::new()))
                    }
                    Err(error) => return Err(anyhow!(error).context(format!("head {raw}"))),
                };
                if current.e_tag.as_deref().map(|e| e.trim_matches('"'))
                    != Some(etag.trim_matches('"'))
                {
                    return Ok((412, Vec::new(), Bytes::new()));
                }
                PutMode::Update(UpdateVersion {
                    e_tag: current.e_tag.clone(),
                    version: current.version.clone(),
                })
            } else {
                PutMode::Overwrite
            };
            let options = PutOptions {
                mode,
                attributes,
                ..Default::default()
            };
            match store.put_opts(&path, PutPayload::from(body), options).await {
                Ok(put) => Ok((
                    200,
                    vec![("etag".into(), quoted(put.e_tag.as_deref()))],
                    Bytes::new(),
                )),
                Err(
                    object_store::Error::AlreadyExists { .. }
                    | object_store::Error::Precondition { .. },
                ) => Ok((412, Vec::new(), Bytes::new())),
                Err(error) => Err(anyhow!(error).context(format!("put {raw}"))),
            }
        }
        ("DELETE", false) => match store.delete(&path).await {
            Ok(()) | Err(object_store::Error::NotFound { .. }) => {
                Ok((204, Vec::new(), Bytes::new()))
            }
            Err(error) => Err(anyhow!(error).context(format!("delete {raw}"))),
        },
        _ => bail!(
            "{method} {} is not an object store operation",
            if key.is_empty() {
                "on the bucket"
            } else {
                "on an object"
            }
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_cloud_storage_store_refuses_multipart_requests() {
        for (method, query) in [
            ("POST", "uploads="),
            ("PUT", "partNumber=1&uploadId=u"),
            ("POST", "uploadId=u"),
            ("DELETE", "uploadId=u"),
        ] {
            let refused = gcs("b", method, "k", query, &[], Bytes::new()).await;
            let error = refused.unwrap_err().to_string();
            assert!(error.contains("multipart"), "{method} {query}: {error}");
        }
    }

    #[test]
    fn a_dot_segment_is_refused() {
        assert!(split_path("/a/../b").is_err());
        assert!(split_path("/a/%2E%2E/b").is_err());
        assert!(split_path("/./b").is_err());
        assert_eq!(
            split_path("/a/b~c.pack?x=1").unwrap(),
            ("a/b~c.pack", "x=1")
        );
        assert_eq!(split_path("/?list-type=2").unwrap(), ("", "list-type=2"));
    }

    #[test]
    fn presigned_urls_match_the_process_presigner() {
        // artifacts/packs.ts presignS3, same inputs, same URL.
        let s3 = S3 {
            endpoint: "https://acct.r2.cloudflarestorage.com",
            bucket: "packs",
            region: "auto",
            key: "AKID",
            secret: "SECRET",
            connect_to: None,
        };
        let at = chrono::DateTime::parse_from_rfc3339("2026-12-01T00:00:00Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        let url = s3.presign(None, "GET", "ns/packs/abc~1.pack", 300, at);
        // `presignS3(settings, 'GET', 'ns/packs/abc~1.pack', 300, new Date('2026-12-01T00:00:00Z'))`'s own output.
        assert_eq!(url, "https://acct.r2.cloudflarestorage.com/packs/ns/packs/abc~1.pack?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKID%2F20261201%2Fauto%2Fs3%2Faws4_request&X-Amz-Date=20261201T000000Z&X-Amz-Expires=300&X-Amz-SignedHeaders=host&X-Amz-Signature=f51291b243d45963368fe8dd7a64c6da060a306d49a3848e827b53eb42b2da85");
    }

    #[tokio::test]
    async fn a_request_goes_to_the_address_the_host_checked() {
        // The endpoint's name resolves nowhere; the request still reaches the
        // address the host checked, because the client is pinned to it.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let at = listener.local_addr().unwrap();
        let served = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut seen = vec![0u8; 4096];
            let n = socket.read(&mut seen).await.unwrap();
            socket
                .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\netag: \"e\"\r\n\r\nok")
                .await
                .unwrap();
            String::from_utf8_lossy(&seen[..n]).into_owned()
        });
        let endpoint = format!("http://store.invalid:{}", at.port());
        let s3 = S3 {
            endpoint: &endpoint,
            bucket: "b",
            region: "auto",
            key: "AKID",
            secret: "SECRET",
            connect_to: Some(at),
        };
        let answer = s3.send("GET", "k", "", &[], Bytes::new()).await.unwrap();
        assert_eq!(answer.0, 200);
        let request = served.await.unwrap();
        assert!(request.starts_with("GET /b/k "), "{request}");
        assert!(
            request
                .to_ascii_lowercase()
                .contains(&format!("host: store.invalid:{}", at.port())),
            "{request}"
        );
    }

    #[tokio::test]
    async fn empty_post_multipart_init_sends_content_length_and_uploads_query() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let at = listener.local_addr().unwrap();
        let served = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut seen = vec![0u8; 4096];
            let n = socket.read(&mut seen).await.unwrap();
            socket
                .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok")
                .await
                .unwrap();
            String::from_utf8_lossy(&seen[..n]).into_owned()
        });
        let endpoint = format!("http://store.invalid:{}", at.port());
        let s3 = S3 {
            endpoint: &endpoint,
            bucket: "b",
            region: "us-west-2",
            key: "AKID",
            secret: "SECRET",
            connect_to: Some(at),
        };
        let answer = s3
            .send("POST", "space%3A1/obj", "uploads=", &[], Bytes::new())
            .await
            .unwrap();
        assert_eq!(answer.0, 200);
        let request = served.await.unwrap();
        assert!(
            request.starts_with("POST /b/space%3A1/obj?uploads= "),
            "{request}"
        );
        assert!(
            request
                .to_ascii_lowercase()
                .contains("content-length: 0\r\n"),
            "{request}"
        );
    }
}
