/* global URL */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "use-intl";
import { loadMessages } from "../i18n/messages.ts";

test("ShiftComparisonDetails renders recycle facility label and room group across locales", async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const temporary = await mkdtemp(path.join(root, ".shift-comparison-test-"));
  try {
    const outfile = path.join(temporary, "shift-comparison-card.mjs");
    await build({
      entryPoints: [path.join(root, "src/components/ShiftComparisonCard.tsx")],
      outfile,
      bundle: true,
      platform: "node",
      format: "esm",
      packages: "external",
      jsx: "automatic",
      alias: {
        "@": path.join(root, "src"),
      },
    });
    const { ShiftComparisonDetails, roomKeyLabel } = await import(pathToFileURL(outfile).href);
    const comparison = {
      planIndex: 0,
      score: 50,
      matched: [],
      missing: ["红云"],
      unexpected: ["阿米娅"],
      misplaced: ["能天使"],
      tiredScheduled: [],
      adjustments: [
        { operator: "红云", currentRoomKey: null, targetRoomKey: "recycle:0", issues: ["missing"] },
        { operator: "阿米娅", currentRoomKey: "recycle:0", targetRoomKey: null, issues: ["unexpected"] },
        { operator: "能天使", currentRoomKey: "recycle:0", targetRoomKey: "trading:0", issues: ["misplaced"] },
      ],
    };

    for (const [locale, expectedLabel, expectedMeeting, expectedHire, expectedProcessing] of [
      ["zh-CN", "回收站", "会客室 1", "办公室 1", "加工站 1"],
      ["zh-TW", "回收站", "會客室 1", "辦公室 1", "加工站 1"],
      ["en", "Recycling Station", "Reception Room 1", "Office 1", "Workshop 1"],
    ]) {
      const messages = await loadMessages(locale, ["records", "components_ShiftComparisonCard", "ArknightsGameData"]);
      assert.equal(roomKeyLabel("recycle:0", locale), expectedLabel);
      assert.equal(roomKeyLabel("recycle:0", locale).includes("1"), false);
      assert.equal(roomKeyLabel("meeting:0", locale), expectedMeeting);
      assert.equal(roomKeyLabel("hire:0", locale), expectedHire);
      assert.equal(roomKeyLabel("processing:0", locale), expectedProcessing);
      const markup = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: "Asia/Shanghai" },
          React.createElement(ShiftComparisonDetails, { comparison }),
        ),
      );
      assert.ok(markup.includes(`data-room-group="recycle"`), `Missing data-room-group="recycle" for ${locale}`);
      assert.ok(markup.includes(expectedLabel), `Missing "${expectedLabel}" in markup for ${locale}`);
      assert.equal(markup.includes(`data-room-group="default"`), false, `Unexpected default room group for ${locale}`);
      assert.equal(markup.includes("未知设施"), false);
      assert.equal(markup.includes("Unknown facility"), false);
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
