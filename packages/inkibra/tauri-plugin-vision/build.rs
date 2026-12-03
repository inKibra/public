const COMMANDS: &[&str] = &["segment_subject"];

fn main() {
  tauri_plugin::Builder::new(COMMANDS)
    .ios_path("ios")
    .build();
}
