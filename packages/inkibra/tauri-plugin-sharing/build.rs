const COMMANDS: &[&str] = &[
  "share_items",
  "can_share_to",
  "share_to_instagram_stories",
  "share_to_tiktok",
  "handle_tiktok_redirect",
];

fn main() {
  tauri_plugin::Builder::new(COMMANDS)
    .android_path("android")
    .ios_path("ios")
    .build();
}
