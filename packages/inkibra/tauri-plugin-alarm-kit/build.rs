const COMMANDS: &[&str] = &[
  "get_authorization_status",
  "request_authorization",
  "schedule_alarm",
  "cancel_alarm",
  "list_alarms",
];

fn main() {
  tauri_plugin::Builder::new(COMMANDS).ios_path("ios").build();
}
