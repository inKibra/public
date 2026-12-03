use serde::{de, Deserialize, Deserializer, Serialize};

/// One photo to segment. `sourceUri` is a `file://` URI inside the app
/// sandbox; the caller owns that trust exactly as it does for
/// `tauri-plugin-camera`'s `saveToPhotos`.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentSubjectRequest {
    pub source_uri: String,
    /// Smallest fraction of the frame a person must occupy to be worth cutting
    /// out. Omitted means the plugin's default; this is a product policy, not a
    /// fact about segmentation, so the caller may override it.
    pub minimum_coverage: Option<f64>,
}

/// Where the subject sits in the frame, normalised to the source image with
/// the origin top-left. This is what lets a caller place type behind or
/// around the person instead of on top of them.
#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubjectBox {
    pub x0: f64,
    pub y0: f64,
    pub x1: f64,
    pub y1: f64,
}

fn deserialize_row_coverage<'de, D>(deserializer: D) -> Result<Vec<f64>, D::Error>
where
    D: Deserializer<'de>,
{
    const ROW_COVERAGE_BINS: usize = 48;
    let row_coverage = Vec::<f64>::deserialize(deserializer)?;
    if row_coverage.len() != ROW_COVERAGE_BINS {
        return Err(de::Error::invalid_length(
            row_coverage.len(),
            &"exactly 48 row coverage values",
        ));
    }
    Ok(row_coverage)
}

/// The result of asking for a matte.
///
/// `NoSubject` is an ordinary outcome, not an error: most photos in a library
/// are equipment, food, or scenery, and a caller segmenting all of them has to
/// tell "nobody here" apart from "segmentation broke".
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "kind"
)]
pub enum SegmentSubjectResponse {
    Subject {
        /// `file://` URI of the alpha cutout written to the temporary directory.
        cutout_uri: String,
        subject_box: SubjectBox,
        /// Pixel width/height of the oriented source image `subject_box` is
        /// normalised against.
        source_width: u32,
        source_height: u32,
        /// Mean 8-bit alpha, normalised to 0...1, for each of 48 equal
        /// horizontal bands of the alpha mask, top band first. Always exactly
        /// 48 entries — computed once, in `SubjectSegmenter`, from the same
        /// alpha buffer that produced `subject_box`.
        #[serde(deserialize_with = "deserialize_row_coverage")]
        row_coverage: Vec<f64>,
    },
    NoSubject,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, to_value};

    fn swift_subject_payload(row_coverage: Vec<f64>) -> serde_json::Value {
        json!({
          "kind": "subject",
          "cutoutUri": "file:///tmp/subject.png",
          "subjectBox": {
            "x0": 0.125,
            "y0": 0.2,
            "x1": 0.875,
            "y1": 0.9,
          },
          "sourceWidth": 4032,
          "sourceHeight": 3024,
          "rowCoverage": row_coverage,
        })
    }

    #[test]
    fn subject_round_trips_the_swift_camel_case_payload() {
        let row_coverage: Vec<f64> = (0..48).map(|index| index as f64 / 47.0).collect();
        let payload = swift_subject_payload(row_coverage.clone());

        let response: SegmentSubjectResponse = serde_json::from_value(payload.clone()).unwrap();
        let SegmentSubjectResponse::Subject {
            cutout_uri,
            subject_box,
            source_width,
            source_height,
            row_coverage: decoded_rows,
        } = response
        else {
            panic!("expected a subject response");
        };

        assert_eq!(cutout_uri, "file:///tmp/subject.png");
        assert_eq!(subject_box.x0, 0.125);
        assert_eq!(subject_box.y0, 0.2);
        assert_eq!(subject_box.x1, 0.875);
        assert_eq!(subject_box.y1, 0.9);
        assert_eq!(source_width, 4032);
        assert_eq!(source_height, 3024);
        assert_eq!(decoded_rows.as_slice(), row_coverage.as_slice());
        assert_eq!(decoded_rows.len(), 48);
        assert_eq!(
            to_value(&SegmentSubjectResponse::Subject {
                cutout_uri,
                subject_box,
                source_width,
                source_height,
                row_coverage: decoded_rows,
            })
            .unwrap(),
            payload
        );
    }

    #[test]
    fn subject_rejects_row_coverage_with_wrong_length() {
        let too_short = swift_subject_payload(vec![0.0; 47]);

        let error = serde_json::from_value::<SegmentSubjectResponse>(too_short)
            .expect_err("rowCoverage must contain exactly 48 values");

        assert!(error.to_string().contains("48"));
    }
}
