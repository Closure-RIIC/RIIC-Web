import { definePlugin } from "nitro";
import { assetCacheControl } from "./http-cache-policy";

import { startActivityCalendarRefresh } from "./activity-calendar";

export default definePlugin((app) => {
  if (process.env.NODE_ENV === "production") app.hooks.hook("close", startActivityCalendarRefresh());
  app.hooks.hook("response", (response, event) => {
    const policy = assetCacheControl(new URL(event.req.url));
    if (policy && response.ok) response.headers.set("Cache-Control", policy);
  });
});
