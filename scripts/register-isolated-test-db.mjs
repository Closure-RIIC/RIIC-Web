import { registerHooks } from "node:module";
import process from "node:process";
import { URL } from "node:url";
import "./register-hooks.mjs";

const url = new URL(process.env.AUTH_INTEGRATION_DATABASE_URL ?? "");
if (!["postgres:", "postgresql:"].includes(url.protocol) || !/^\/[\w-]+_test$/.test(url.pathname)
  || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.search || url.hash) {
  throw new Error("An isolated loopback PostgreSQL *_test database URL is required");
}
process.env.DATABASE_URL = url.href;
process.env.FORCE_REBIND_TEST_DATABASE_URL = url.href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@tanstack/react-start/server-only" || specifier === "server-only") {
      return { shortCircuit: true, url: "data:text/javascript,export{}" };
    }
    return next(specifier, context);
  },
});
