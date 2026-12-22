import type { Plugin } from "vite";

type CatalogVariant = (locale: string, namespace: string, catalog: Record<string, unknown>, file: string) => Record<string, unknown>;

/** Node's source tests need JSON attributes; Vite's dev client serves JSON as JS. */
export function i18nDevJsonModules(variant?: CatalogVariant): Plugin {
  return {
    name: "riic-i18n-dev-json",
    apply: variant ? undefined : "serve",
    enforce: "pre",
    // Lazy catalogs are cached outside the React module tree. Refresh only
    // the changed namespace, keeping the user's open conversation and draft.
    async hotUpdate({ type, file, modules, timestamp, read }) {
      if (type !== "update" || this.environment.name !== "client" || !modules.length) return;
      const match = /\/messages\/([^/]+)\/([^/]+)\.json$/.exec(file.replaceAll("\\", "/"));
      if (!match) return;
      const [, locale, namespace] = match;
      const input = JSON.parse(await read());
      const catalog = variant ? variant(locale, namespace, input, file.replaceAll("\\", "/")) : input;
      const seen = new Set<typeof modules[number]>();
      for (const mod of modules) this.environment.moduleGraph.invalidateModule(mod, seen, timestamp, true);
      this.environment.hot.send("riic:catalog", { locale, namespace, catalog });
      return [];
    },
    transform(code, id) {
      const file = id.replaceAll("\\", "/");
      const match = variant && /\/messages\/([^/]+)\/([^/]+)\.json(?:\?|$)/.exec(file);
      if (match) {
        const catalog = JSON.parse(code);
        const selected = variant(match[1], match[2], catalog, file);
        if (selected !== catalog) return { code: JSON.stringify(selected), map: null };
      }
      if (this.environment.mode !== "dev" || this.environment.name !== "client" || !/\/src\/i18n\/loaders\/[^/]+\.ts(?:\?|$)/.test(file)) return;
      return { code: code.replaceAll(', { with: { type: "json" } }', ""), map: null };
    },
  };
}
