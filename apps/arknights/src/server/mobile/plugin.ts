import { definePlugin } from "nitro";
import { mobileMirror } from "./mirror.ts";

export default definePlugin(app => {
  if (process.env.NODE_ENV !== "production") return;
  function refresh() {
    void mobileMirror.sync().catch(() => {
      // Never log signed CDN URLs or filesystem paths.
      console.error("[mobile] Sync failed during %s. Cached version: %s. Retrying in 10 minutes.",
        mobileMirror.phase(), mobileMirror.available() ?? "none");
    });
  }
  refresh();
  const interval = setInterval(refresh, 10 * 60_000);
  interval.unref();
  app.hooks.hook("close", () => clearInterval(interval));
});
