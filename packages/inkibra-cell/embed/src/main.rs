//! `cell-embedd`: the node's embeddings helper. The AI catalog's `encoders`
//! provider (cloudflare/ai/providers/encoders.ts) starts one and keeps it;
//! it reads requests on stdin and answers on stdout, a line each, and
//! leaves when its stdin closes (with the process that started it).
//!
//! ```text
//! -> <id> embed {"model":"bekko-static-v1-slim-32k-256","text":["…","…"]}
//! <- <id> ok {"shape":[2,256],"data":[[…],[…]],"pooling":"mean"}
//! -> <id> models
//! <- <id> ok [{"name":"…","dimensions":256,…}]
//! <- <id> err <why>
//! ```
//!
//! An `ok` answer to `embed` is Workers AI's text-embedding answer as it
//! is, so the provider passes the bytes on unparsed. Every vector is unit
//! length (a model that does not normalize its own output is normalized
//! here), so a dot product is the cosine. A text none of whose tokens the
//! model knows is all zeros.

use std::io::{self, BufRead, Write};

use serde::{Deserialize, Serialize};

/// What `models` tells the catalog about one compiled-in model.
#[derive(Serialize)]
struct Model {
    /// The name under `@inkibra/encoders/`: the model and its width.
    name: &'static str,
    dimensions: usize,
    /// Where the weights came from: a Hugging Face repository at a revision.
    source: &'static str,
    revision: &'static str,
    license: Option<&'static str>,
    multilingual: bool,
    /// How the table is stored.
    quantization: &'static str,
}

#[derive(Deserialize)]
struct Embed {
    model: String,
    text: Vec<String>,
}

/// One compiled-in model: its row for `models`, and its encoder writing
/// unit-length vectors as JSON arrays.
struct Compiled {
    model: Model,
    encode: fn(&[String], &mut Vec<u8>),
}

fn unit(vector: &mut [f32]) {
    let norm = vector.iter().map(|x| x * x).sum::<f32>().sqrt();
    if norm > 0.0 && norm.is_finite() {
        for x in vector.iter_mut() {
            *x /= norm;
        }
    }
}

fn write_vector(vector: &[f32], out: &mut Vec<u8>) {
    out.push(b'[');
    for (n, x) in vector.iter().enumerate() {
        if n > 0 {
            out.push(b',');
        }
        // (Finite by construction; serde_json writes the shortest text that reads back as this f32.)
        serde_json::to_writer(&mut *out, x).expect("a finite f32 is JSON");
    }
    out.push(b']');
}

macro_rules! compiled {
    ($name:literal, $krate:ident) => {
        Compiled {
            model: Model {
                name: $name,
                dimensions: $krate::DIMENSIONS,
                source: $krate::model::MODEL_ID,
                revision: $krate::model::MODEL_REVISION,
                license: $krate::model::LICENSE,
                multilingual: $krate::model::MULTILINGUAL,
                // (ese stores a row as unsigned bytes, `ese_build::Quant::U8`; encoders
                // calls the same choice its `int8` feature.)
                quantization: "u8",
            },
            encode: |texts, out| {
                let mut vector = [0f32; $krate::DIMENSIONS];
                for (n, text) in texts.iter().enumerate() {
                    if n > 0 {
                        out.push(b',');
                    }
                    $krate::encode_into(text, &mut vector);
                    if !$krate::model::NORMALIZE {
                        unit(&mut vector);
                    }
                    write_vector(&vector, out);
                }
            },
        }
    };
}

fn models() -> [Compiled; 2] {
    [
        compiled!(
            "bekko-static-v1-slim-32k-256",
            cell_embed_bekko_static_v1_slim_32k_256
        ),
        compiled!("potion-retrieval-32m", cell_embed_potion_retrieval_32m),
    ]
}

fn answer(models: &[Compiled], verb: &str, body: &str, out: &mut Vec<u8>) -> Result<(), String> {
    match verb {
        "models" => {
            let rows: Vec<&Model> = models.iter().map(|compiled| &compiled.model).collect();
            serde_json::to_writer(&mut *out, &rows).map_err(|error| error.to_string())
        }
        "embed" => {
            let request: Embed = serde_json::from_str(body).map_err(|error| error.to_string())?;
            let compiled = models
                .iter()
                .find(|compiled| compiled.model.name == request.model)
                .ok_or_else(|| format!("no model {}", request.model))?;
            out.extend_from_slice(
                format!(
                    r#"{{"shape":[{},{}],"data":["#,
                    request.text.len(),
                    compiled.model.dimensions
                )
                .as_bytes(),
            );
            (compiled.encode)(&request.text, out);
            out.extend_from_slice(br#"],"pooling":"mean"}"#);
            Ok(())
        }
        other => Err(format!("no operation {other}")),
    }
}

/// The answer buffer kept between requests, at most.
const KEPT_BUFFER: usize = 1 << 20;

fn main() -> io::Result<()> {
    let models = models();
    let stdin = io::stdin().lock();
    let mut stdout = io::stdout().lock();
    let mut out = Vec::new();
    for line in stdin.lines() {
        let line = line?;
        let mut parts = line.splitn(3, ' ');
        let (Some(id), Some(verb)) = (parts.next(), parts.next()) else {
            continue;
        };
        let body = parts.next().unwrap_or("");
        out.clear();
        out.extend_from_slice(id.as_bytes());
        out.extend_from_slice(b" ok ");
        let head = out.len();
        if let Err(why) = answer(&models, verb, body, &mut out) {
            out.truncate(head - 3);
            out.extend_from_slice(b"err ");
            out.extend_from_slice(why.replace('\n', " ").as_bytes());
        }
        out.push(b'\n');
        stdout.write_all(&out)?;
        stdout.flush()?;
        // One large batch must not leave its buffer with the process for good.
        if out.capacity() > KEPT_BUFFER {
            out = Vec::new();
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn embed(model: &str, text: &[&str]) -> serde_json::Value {
        let mut out = Vec::new();
        let body = serde_json::json!({ "model": model, "text": text }).to_string();
        answer(&models(), "embed", &body, &mut out).expect("embeds");
        serde_json::from_slice(&out).expect("JSON")
    }

    fn vectors(answer: &serde_json::Value) -> Vec<Vec<f32>> {
        serde_json::from_value(answer["data"].clone()).expect("vectors")
    }

    fn dot(a: &[f32], b: &[f32]) -> f32 {
        a.iter().zip(b).map(|(x, y)| x * y).sum()
    }

    #[test]
    fn every_model_answers_its_shape_with_unit_vectors() {
        for compiled in models() {
            let name = compiled.model.name;
            let answer = embed(name, &["a cell restored from a checkpoint", "Paris"]);
            assert_eq!(answer["shape"], serde_json::json!([2, compiled.model.dimensions]), "{name}");
            assert_eq!(answer["pooling"], "mean", "{name}");
            for vector in vectors(&answer) {
                assert_eq!(vector.len(), compiled.model.dimensions, "{name}");
                assert!((dot(&vector, &vector) - 1.0).abs() < 1e-4, "{name}: unit length");
            }
        }
    }

    #[test]
    fn the_same_text_is_the_same_vector_and_a_related_one_is_nearer() {
        for compiled in models() {
            let name = compiled.model.name;
            let got = vectors(&embed(
                name,
                &[
                    "How do I restore a database from a backup?",
                    "How do I restore a database from a backup?",
                    "Recovering a database from its last snapshot",
                    "A recipe for lemon cake with almonds",
                ],
            ));
            assert_eq!(got[0], got[1], "{name}: deterministic");
            assert!(dot(&got[0], &got[2]) > dot(&got[0], &got[3]) + 0.1, "{name}: related text is nearer");
        }
    }

    #[test]
    fn a_text_with_no_known_token_is_finite() {
        for compiled in models() {
            let got = vectors(&embed(compiled.model.name, &["\u{10FFFF}", ""]));
            assert!(got.iter().flatten().all(|x| x.is_finite()), "{}", compiled.model.name);
        }
    }

    #[test]
    fn an_unknown_model_and_an_unknown_operation_are_refused() {
        let mut out = Vec::new();
        assert_eq!(
            answer(&models(), "embed", r#"{"model":"nobody","text":["a"]}"#, &mut out),
            Err("no model nobody".into())
        );
        assert_eq!(answer(&models(), "sing", "", &mut out), Err("no operation sing".into()));
    }

    #[test]
    fn models_lists_each_with_its_pinned_source() {
        let mut out = Vec::new();
        answer(&models(), "models", "", &mut out).expect("lists");
        let rows: serde_json::Value = serde_json::from_slice(&out).expect("JSON");
        assert_eq!(rows[0]["name"], "bekko-static-v1-slim-32k-256");
        assert_eq!(rows[0]["dimensions"], 256);
        assert_eq!(rows[0]["source"], "flowercomputers/bekko-static-v1-slim-32k");
        assert_eq!(rows[0]["revision"].as_str().map(str::len), Some(40));
        assert_eq!(rows[1]["name"], "potion-retrieval-32m");
        assert_eq!(rows[1]["dimensions"], 512);
    }
}
