import type { Plugin } from "vite";

/** Node's source tests need JSON attributes; Vite's dev client serves JSON as JS. */
export function i18nDevJsonModules(): Plugin {
  return {
    name: "riic-i18n-dev-json",
    apply: "serve",
    enforce: "pre",
    // Lazy catalogs are cached outside the React module tree. Refresh only
    // the changed namespace, keeping the user's open conversation and draft.
    async hotUpdate({ type, file, modules, timestamp, read }) {
      if (type !== "update" || this.environment.name !== "client" || !modules.length) return;
      const match = /\/messages\/([^/]+)\/([^/]+)\.json$/.exec(file.replaceAll("\\", "/"));
      if (!match) return;
      const [, locale, namespace] = match;
      const catalog = JSON.parse(await read());
      const seen = new Set<typeof modules[number]>();
      for (const mod of modules) this.environment.moduleGraph.invalidateModule(mod, seen, timestamp, true);
      this.environment.hot.send("riic:catalog", { locale, namespace, catalog });
      return [];
    },
    transform(code, id) {
      if (this.environment.name !== "client" || !/\/src\/i18n\/loaders\/[^/]+\.ts(?:\?|$)/.test(id.replaceAll("\\", "/"))) return;
      return { code: code.replaceAll(', { with: { type: "json" } }', ""), map: null };
    },
  };
}
