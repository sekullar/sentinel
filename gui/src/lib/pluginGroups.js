const SYSTEM_PLUGINS = new Set([
  "away_toggle",
  "system_monitor",
  "power_lock",
  "power_shutdown",
  "power_cancel_shutdown",
]);
const MEDIA_PLUGINS = new Set(["spotify", "steam"]);
const FILES_PLUGINS = new Set(["file_explorer", "file_send"]);
const VISUAL_PLUGINS = new Set(["image_gen", "image_send", "photoshop"]);
const WEB_PLUGINS = new Set(["web_search", "browser_task"]);

function getPluginGroup(name) {
  if (typeof name !== "string") return "other";
  if (name.startsWith("calendar_")) return "calendar";
  if (name.startsWith("mail_")) return "email";
  if (name.startsWith("power_") || SYSTEM_PLUGINS.has(name)) return "system";
  if (MEDIA_PLUGINS.has(name)) return "media";
  if (FILES_PLUGINS.has(name)) return "files";
  if (VISUAL_PLUGINS.has(name)) return "visual";
  if (WEB_PLUGINS.has(name)) return "web";
  if (name === "whatsapp") return "messaging";
  return "other";
}

export function groupPlugins(plugins) {
  const groups = {};
  for (const plugin of plugins) {
    const key = getPluginGroup(plugin.name);
    if (!groups[key]) {
      groups[key] = [];
    }
    groups[key].push(plugin);
  }
  return groups;
}
