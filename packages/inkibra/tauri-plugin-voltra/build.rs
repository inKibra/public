const COMMANDS: &[&str] = &["get_live_activity_availability", "start_live_activity", "update_live_activity", "end_live_activity", "set_widget_state"];

fn main() {
  tauri_plugin::Builder::new(COMMANDS)
    .ios_path("ios")
    .build();
}
