// Copyright 2026 Deno Land Inc. Apache-2.0 license.

//! The Queue cell's policy boundary: one JSON request, answered from
//! `celld-logic`. It is a file of its own so that a host whose cell is not
//! in this process (the Bun engine, through `crates/policy`) compiles the
//! same function celld's engines call.

use anyhow::anyhow;
use anyhow::Context;
use anyhow::Result;

/// One policy request from the cell, by its `op`, answered from
/// `celld_logic::queue`.
pub(crate) fn run(request: &serde_json::Value) -> Result<serde_json::Value> {
    let integer = |object: &serde_json::Value, name: &str| -> Result<i64> {
        object
            .get(name)
            .and_then(serde_json::Value::as_i64)
            .ok_or_else(|| anyhow!("Queue policy input has no integer {name}"))
    };
    let optional_integer = |object: &serde_json::Value, name: &str| -> Result<Option<i64>> {
        match object.get(name) {
            None | Some(serde_json::Value::Null) => Ok(None),
            Some(value) => value
                .as_i64()
                .map(Some)
                .ok_or_else(|| anyhow!("Queue policy input {name} is not an integer")),
        }
    };

    match request.get("op").and_then(serde_json::Value::as_str) {
        Some("rearm") => Ok(serde_json::json!(celld_logic::queue::rearm(
            integer(request, "now")?,
            optional_integer(request, "batchDeadline")?,
            optional_integer(request, "earliestVisible")?,
            optional_integer(request, "earliestLeaseExpiry")?,
            optional_integer(request, "nextSweep")?,
        ))),
        Some("capacity") => {
            let active = usize::try_from(integer(request, "active")?)
                .map_err(|_| anyhow!("Queue active concurrency is out of range"))?;
            let maximum = u16::try_from(integer(request, "maximum")?)
                .map_err(|_| anyhow!("Queue max concurrency is out of range"))?;
            Ok(serde_json::json!(celld_logic::queue::can_install_lease(
                active, maximum,
            )))
        }
        Some("retries") => {
            let now = integer(request, "now")?;
            let entries = request
                .get("entries")
                .and_then(serde_json::Value::as_array)
                .ok_or_else(|| anyhow!("Queue retry policy has no entries"))?;
            let mut results = Vec::with_capacity(entries.len());
            for entry in entries {
                let seconds = |name: &str| -> Result<Option<u32>> {
                    optional_integer(entry, name)?
                        .map(|value| {
                            u32::try_from(value)
                                .map_err(|_| anyhow!("Queue retry {name} is out of range"))
                        })
                        .transpose()
                };
                let attempt = u16::try_from(integer(entry, "attempt")?)
                    .map_err(|_| anyhow!("Queue retry attempt is out of range"))?;
                let max_retries = u16::try_from(integer(entry, "maxRetries")?)
                    .map_err(|_| anyhow!("Queue maxRetries is out of range"))?;
                results.push(serde_json::json!({
                    "at": celld_logic::queue::retry_at(
                        now,
                        seconds("explicitSeconds")?,
                        seconds("configuredSeconds")?,
                    ),
                    "exhausted": celld_logic::queue::exhausted(attempt, max_retries),
                }));
            }
            Ok(serde_json::Value::Array(results))
        }
        Some("expiry") => {
            let now = integer(request, "now")?;
            let entries = request
                .get("entries")
                .and_then(serde_json::Value::as_array)
                .ok_or_else(|| anyhow!("Queue expiry policy has no entries"))?;
            let mut results = Vec::with_capacity(entries.len());
            for entry in entries {
                let prior_failures = u16::try_from(integer(entry, "priorFailures")?)
                    .map_err(|_| anyhow!("Queue priorFailures is out of range"))?;
                let max_retries = u16::try_from(integer(entry, "maxRetries")?)
                    .map_err(|_| anyhow!("Queue maxRetries is out of range"))?;
                let configured = optional_integer(entry, "configuredSeconds")?
                    .map(|value| {
                        u32::try_from(value)
                            .map_err(|_| anyhow!("Queue retry delay is out of range"))
                    })
                    .transpose()?;
                let purge = entry
                    .get("purgeOnSettle")
                    .and_then(serde_json::Value::as_bool)
                    .ok_or_else(|| anyhow!("Queue expiry has no purgeOnSettle"))?;
                let expired = celld_logic::queue::expire_lease(
                    now,
                    prior_failures,
                    max_retries,
                    configured,
                    purge,
                );
                let action = match expired.action {
                    celld_logic::queue::ExpiredLeaseAction::RetryAt(at) => {
                        serde_json::json!({ "kind": "retry", "at": at })
                    }
                    celld_logic::queue::ExpiredLeaseAction::Exhausted => {
                        serde_json::json!({ "kind": "exhausted" })
                    }
                    celld_logic::queue::ExpiredLeaseAction::DeletePurged => {
                        serde_json::json!({ "kind": "delete-purged" })
                    }
                };
                results.push(serde_json::json!({
                    "attempt": expired.attempt,
                    "action": action,
                }));
            }
            Ok(serde_json::Value::Array(results))
        }
        Some("batch") => {
            let now = integer(request, "now")?;
            let max_batch_size = usize::try_from(integer(request, "maxBatchSize")?)
                .map_err(|_| anyhow!("Queue maxBatchSize is out of range"))?;
            let rows = request
                .get("rows")
                .and_then(serde_json::Value::as_array)
                .ok_or_else(|| anyhow!("Queue batch policy has no rows"))?;
            let rows = rows
                .iter()
                .map(|row| {
                    let generation = row
                        .get("leaseGeneration")
                        .and_then(serde_json::Value::as_str)
                        .ok_or_else(|| anyhow!("Queue row has no leaseGeneration"))?
                        .parse::<u64>()
                        .context("Queue leaseGeneration is invalid")?;
                    Ok(celld_logic::queue::BatchRow {
                        seq: integer(row, "seq")?,
                        visible_at: integer(row, "visibleAt")?,
                        lease_generation: generation,
                        leased_until: optional_integer(row, "leasedUntil")?,
                        purge_on_settle: row
                            .get("purgeOnSettle")
                            .and_then(serde_json::Value::as_bool)
                            .ok_or_else(|| anyhow!("Queue row has no purgeOnSettle"))?,
                    })
                })
                .collect::<Result<Vec<_>>>()?;
            let plan = celld_logic::queue::batch_plan(now, &rows, max_batch_size)?;
            Ok(serde_json::json!({
                "leases": plan.leases.into_iter().map(|lease| serde_json::json!({
                    "seq": lease.seq,
                    "generation": lease.generation.to_string(),
                    "reclaimed": lease.reclaimed,
                })).collect::<Vec<_>>(),
                "deletePurged": plan.delete_purged,
            }))
        }
        Some("settlement") => {
            let members = |name: &str| -> Result<Vec<celld_logic::queue::LeaseMember<'_>>> {
                request
                    .get(name)
                    .and_then(serde_json::Value::as_array)
                    .ok_or_else(|| anyhow!("Queue settlement policy has no {name}"))?
                    .iter()
                    .map(|member| {
                        let string = |field: &str| -> Result<&str> {
                            member
                                .get(field)
                                .and_then(serde_json::Value::as_str)
                                .ok_or_else(|| anyhow!("Queue settlement member has no {field}"))
                        };
                        Ok(celld_logic::queue::LeaseMember {
                            seq: string("seq")?
                                .parse::<i64>()
                                .context("Queue settlement sequence is invalid")?,
                            message_id: string("messageId")?,
                            generation: string("generation")?
                                .parse::<u64>()
                                .context("Queue settlement generation is invalid")?,
                        })
                    })
                    .collect()
            };
            let current = members("current")?;
            let submitted = members("submitted")?;
            Ok(serde_json::json!(celld_logic::queue::settlement_matches(
                &current, &submitted,
            )))
        }
        Some("purge") => {
            let now = integer(request, "now")?;
            let rows = request
                .get("rows")
                .and_then(serde_json::Value::as_array)
                .ok_or_else(|| anyhow!("Queue purge policy has no rows"))?
                .iter()
                .map(|row| {
                    Ok(celld_logic::queue::PurgeRow {
                        seq: row
                            .get("seq")
                            .and_then(serde_json::Value::as_str)
                            .ok_or_else(|| anyhow!("Queue purge row has no sequence"))?
                            .parse::<i64>()
                            .context("Queue purge sequence is invalid")?,
                        lease_id_present: row
                            .get("leaseIdPresent")
                            .and_then(serde_json::Value::as_bool)
                            .ok_or_else(|| anyhow!("Queue purge row has no lease state"))?,
                        leased_until: optional_integer(row, "leasedUntil")?,
                    })
                })
                .collect::<Result<Vec<_>>>()?;
            let plan = celld_logic::queue::purge_plan(now, &rows);
            Ok(serde_json::json!({
                "delete": plan.delete.into_iter().map(|seq| seq.to_string()).collect::<Vec<_>>(),
                "markForSettle": plan.mark_for_settle.into_iter().map(|seq| seq.to_string()).collect::<Vec<_>>(),
            }))
        }
        Some(other) => Err(anyhow!("unknown Queue policy operation {other:?}")),
        None => Err(anyhow!("Queue policy input has no op")),
    }
}
