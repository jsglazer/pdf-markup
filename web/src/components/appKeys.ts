/** ⌘O, ⌘W, ⌥⌘S and ⌃Tab / ⌃⇧Tab belong to the app's menu (Update007), never to the page. */
export function isAppMenuKey(e: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey">): boolean {
  const key = e.key.toLowerCase();
  if (e.metaKey && !e.altKey && !e.ctrlKey && (key === "o" || key === "w")) return true;
  if (e.metaKey && e.altKey && !e.ctrlKey && e.code === "KeyS") return true;
  return e.ctrlKey && !e.metaKey && e.key === "Tab";
}
