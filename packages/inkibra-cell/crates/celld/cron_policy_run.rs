//! The reserved cron cell's schedule decision over JSON-free values: one
//! function, called by this crate's V8 op and by the policy library a cell
//! in another process loads (`crates/policy`), so neither keeps a copy that
//! can drift from `celld_logic::cron`.

/// What `plan` answers: which of the caller's expressions the fired
/// occurrence belongs to (by their index in the caller's list), when to arm
/// next, and whether that deadline is a failure backoff.
pub struct CronPlan {
    pub matching: Vec<usize>,
    pub arm_at: Option<i64>,
    pub arm_is_retry: bool,
}

/// `fired_ms` negative means "arming only, nothing fired".
pub fn plan(
    expressions: &[String],
    fired_ms: i64,
    now_ms: i64,
    retry: i64,
    failed: bool,
) -> CronPlan {
    let mut crons = Vec::with_capacity(expressions.len());
    // Where each parsed expression sits in the list the caller passed. A
    // malformed expression is already refused at deploy, but one can still
    // arrive here. Skipping it keeps one bad entry from silencing a script's
    // other crons, and this map is what keeps the skip from renumbering
    // them: the caller reports `controller.cron` by index, so a shifted
    // index names the wrong expression for every entry after the bad one.
    let mut positions = Vec::with_capacity(expressions.len());
    for (index, expression) in expressions.iter().enumerate() {
        if let Ok(cron) = celld_logic::cron::parse(expression) {
            crons.push(cron);
            positions.push(index);
        }
    }
    let celld_logic::cron::Plan {
        matching,
        arm_at,
        arm_is_retry,
    } = celld_logic::cron::plan(
        &crons,
        (fired_ms >= 0).then_some(fired_ms),
        now_ms,
        retry,
        failed,
    );
    CronPlan {
        matching: matching.into_iter().map(|index| positions[index]).collect(),
        arm_at,
        arm_is_retry,
    }
}

/// Why each expression does not parse, by its index; empty when all do.
pub fn check(expressions: &[String]) -> Vec<(usize, String)> {
    expressions
        .iter()
        .enumerate()
        .filter_map(|(index, expression)| {
            celld_logic::cron::parse(expression)
                .err()
                .map(|error| (index, error.to_string()))
        })
        .collect()
}
