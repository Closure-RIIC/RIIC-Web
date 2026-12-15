import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { APP_LOCALES } from "@riic/contracts/locale";
import { withoutSkland } from "../../apps/arknights/i18n/without-skland.ts";
import { icu } from "./icu.mjs";

const legal = new Set(["app_terms_page", "app_privacy_page", "gacha_archive_privacy", "legal_updates"]);
const root = new URL("../../apps/arknights/messages/", import.meta.url);
const signature = value => icu.find(value).map(token => token.name).sort();
const leaves = value => typeof value === "string" ? [value] : Object.values(value).flatMap(leaves);

for (const locale of APP_LOCALES) {
  test(`sync disabled keeps legal disclosures, ICU placeholders and usable MAA help in ${locale}`, () => {
    for (const name of readdirSync(new URL(locale + "/", root)).filter(file => file.endsWith(".json"))) {
      const file = new URL(locale + "/" + name, root);
      const namespace = name.slice(0, -5);
      const source = JSON.parse(readFileSync(file, "utf8"));
      const original = structuredClone(source);
      const selected = withoutSkland(locale, namespace, source, file.pathname);
      assert.deepEqual(source, original, name + " mutated the enabled catalog");
      if (legal.has(namespace)) {
        assert.deepEqual(selected, original, name);
        continue;
      }
      assert.doesNotMatch(leaves(selected).join("\n"), /森空[岛島]|skland/i, name);
      if (namespace === "ImportGuide") assert.match(selected.part11, /MAA/);
      if (namespace === "records") {
        assert.match(selected.app_help_owned_operators_page_content4.value[1], /Arknights_OperBox_Export\.json/);
        continue;
      }
      for (const [key, value] of Object.entries(selected)) {
        if (value === source[key] || typeof value !== "string") continue;
        const label = name + "." + key;
        assert.ok(Object.hasOwn(source, key), label);
        assert.deepEqual(icu.validate(value), [], label);
        const expected = signature(source[key]);
        if (namespace === "setup_dialog" && key === "additional1") expected.splice(expected.indexOf("choice2"), 1);
        assert.deepEqual(signature(value), expected, label);
      }
    }
  });
}
