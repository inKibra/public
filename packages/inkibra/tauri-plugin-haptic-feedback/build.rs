const COMMANDS: &[&str] = &["impact_feedback", "selection_feedback", "notification_feedback"];

fn main() {
  tauri_plugin::Builder::new(COMMANDS)
    .android_path("android")
    .ios_path("ios")
    .build();
}
