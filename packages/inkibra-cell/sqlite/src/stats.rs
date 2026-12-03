use serde_json::{json, Value};

/// Count, mean and percentiles of microsecond samples.
pub fn summary(samples: &[f64]) -> Value {
    if samples.is_empty() {
        return json!({ "n": 0 });
    }
    let mut sorted = samples.to_vec();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let at = |q: f64| {
        let index = ((sorted.len() as f64 - 1.0) * q).round() as usize;
        (sorted[index] * 10.0).round() / 10.0
    };
    let mean = sorted.iter().sum::<f64>() / sorted.len() as f64;
    json!({
        "n": sorted.len(),
        "mean": (mean * 10.0).round() / 10.0,
        "p50": at(0.50),
        "p95": at(0.95),
        "p99": at(0.99),
        "max": at(1.0),
    })
}
