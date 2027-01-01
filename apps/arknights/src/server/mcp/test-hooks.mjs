import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "server-only" || specifier === "@tanstack/react-start/server-only") {
      return { shortCircuit: true, url: "data:text/javascript,export{}" };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.endsWith(".json") && context.importAttributes?.type !== "json") {
      return {
        shortCircuit: true,
        format: "json",
        source: readFileSync(fileURLToPath(url), "utf8"),
      };
    }
    if (url.endsWith("/packages/arknights-domain/src/blueprint.ts")) {
      const code = readFileSync(fileURLToPath(url), "utf8");
      const transformed = transformSync(code, { loader: "ts", format: "esm", target: "node22" });
      return {
        shortCircuit: true,
        format: "module",
        source: transformed.code,
      };
    }
    return next(url, context);
  },
});
