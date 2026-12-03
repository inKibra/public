const COMMANDS: &[&str] = &[
  "has_native_backend",
  "capture_photo",
  "pick_assets",
  "save_to_photos",
  "check_permissions",
  "request_permissions",
];

fn main() {
  tauri_plugin::Builder::new(COMMANDS)
    .ios_path("ios")
    .build();
}
