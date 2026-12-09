import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { registerMessages } from "./i18n/localize.ts";
import {
  DEFAULT_ROTATION_PROFILE,
  ROTATION_OPTIONS,
  SELECTABLE_ROTATION_OPTIONS,
  decodeRotationKey,
  decodeSubmittableRotationKey,
  encodeRotationKey,
  isRotationProfile,
  isRotationTiming,
  isSubmittableRotationProfile,
  isSubmittableRotationTiming,
  normalizeRotationProfile,
  rotationDescription,
  rotationDurations,
  rotationOption,
  rotationShiftCount,
  rotationShiftCountFromKey,
} from "./rotation-settings.ts";

const domainRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
registerMessages("zh-CN", {
  RotationLabels: JSON.parse(readFileSync(path.join(domainRoot, "messages/zh-CN/RotationLabels.json"), "utf8")),
  rotation_settings: JSON.parse(readFileSync(path.join(domainRoot, "messages/zh-CN/rotation_settings.json"), "utf8")),
});

test("exposes only the intended selectable presets while keeping all solver contract profiles readable", () => {
  assert.deepEqual(SELECTABLE_ROTATION_OPTIONS.map(({ profile }) => profile), [
    "abc_12_12_12",
    "abc_12_6_6",
    "main_backup_24_24",
  ]);
  assert.deepEqual(ROTATION_OPTIONS.map(({ profile }) => profile), [
    "abc_12_6_6",
    "main_backup_12_12",
    "abc_12_12_12",
    "main_backup_24_24",
    "single_24",
    "fiammetta_8_8_4_4",
    "abyssal_7_5_7_5",
  ]);
  assert.equal(isRotationProfile("abc_12_6_6"), true);
  assert.equal(isRotationProfile("abc_12_12_12"), true);
  assert.equal(isRotationProfile("main_backup_24_24"), true);
  assert.equal(isRotationProfile("single_24"), true);
  assert.equal(isRotationProfile("generic_single"), true);
  assert.equal(isRotationProfile("auto"), true);
  // 已隐藏的预设不再出现在前端选择器中，但旧会话与复现包仍可继续读取。
  assert.equal(isRotationProfile("main_backup_12_12"), true);
  assert.equal(isRotationProfile("fiammetta_8_8_4_4"), true);
  assert.equal(isRotationProfile("abyssal_7_5_7_5"), true);
  assert.equal(isRotationProfile("auto_rotation"), false);
  assert.equal(isRotationProfile("auto_24_24"), false);
});

test("keeps the worker-defined durations for every supported profile", () => {
  assert.deepEqual(rotationOption("abc_12_6_6").durations, [12, 6, 6]);
  assert.deepEqual(rotationOption("main_backup_12_12").durations, [12, 12]);
  assert.deepEqual(rotationOption("abc_12_12_12").durations, [12, 12, 12]);
  assert.deepEqual(rotationOption("main_backup_24_24").durations, [24, 24]);
  assert.deepEqual(rotationOption("auto").durations, [24, 24]);
  assert.deepEqual(rotationDurations("fiammetta_8_8_4_4"), [8, 8, 4, 4]);
  assert.deepEqual(rotationDurations("auto"), [24, 24]);
  assert.equal(rotationShiftCount("auto"), 2);
  assert.equal(rotationShiftCount("main_backup_24_24"), 2);
  assert.equal(rotationDescription("abc_12_12_12", "zh-CN"), "一天两换三班倒 · 12/12/12 小时");
  assert.equal(rotationDescription("abc_12_6_6", "zh-CN"), "一天三换三班倒 · 12/6/6 小时");
  assert.equal(rotationDescription("main_backup_24_24", "zh-CN"), "主备两班轮换 · 24/24 小时");
  assert.equal(rotationDescription("auto", "zh-CN"), "一键自动轮换 · 24/24 小时");
  assert.notEqual(rotationDescription("auto", "zh-CN"), rotationDescription("main_backup_24_24", "zh-CN"));
});

test("bare auto, explicit auto, and timed main_backup_24_24 round-trip cleanly without confusion", () => {
  assert.equal(encodeRotationKey("auto"), "auto");
  assert.equal(decodeRotationKey("auto"), "auto");
  assert.equal(rotationShiftCountFromKey("auto"), 2);

  const explicitAuto = { topology: "auto", shift_hours: [24, 24] } as const;
  assert.equal(encodeRotationKey(explicitAuto), "auto_24_24");
  assert.deepEqual(decodeRotationKey("auto_24_24"), explicitAuto);
  assert.deepEqual(decodeRotationKey("auto_16_8"), { topology: "auto", shift_hours: [16, 8] });
  assert.equal(rotationShiftCountFromKey("auto_24_24"), 2);

  assert.equal(encodeRotationKey("main_backup_24_24"), "main_backup_24_24");
  assert.equal(decodeRotationKey("main_backup_24_24"), "main_backup_24_24");
  assert.equal(rotationShiftCountFromKey("main_backup_24_24"), 2);
  assert.notEqual(encodeRotationKey("auto"), encodeRotationKey("main_backup_24_24"));
  assert.notEqual(encodeRotationKey(explicitAuto), encodeRotationKey("main_backup_24_24"));
});

test("invalid persisted values fall back to the existing default profile", () => {
  assert.equal(normalizeRotationProfile("auto"), "auto");
  assert.equal(normalizeRotationProfile("fiammetta_8_8_4_4"), "fiammetta_8_8_4_4");
  assert.equal(normalizeRotationProfile("automatic"), DEFAULT_ROTATION_PROFILE);
  assert.equal(normalizeRotationProfile(null), DEFAULT_ROTATION_PROFILE);
});

test("separates readable output-only generic profiles from submittable solver inputs", () => {
  assert.equal(isRotationProfile("generic_main_backup"), true);
  assert.equal(isRotationProfile("generic_abc"), true);
  assert.equal(decodeRotationKey("generic_main_backup"), "generic_main_backup");
  assert.equal(decodeRotationKey("generic_abc"), "generic_abc");

  assert.equal(isSubmittableRotationProfile("generic_single"), false);
  assert.equal(isSubmittableRotationProfile("generic_main_backup"), false);
  assert.equal(isSubmittableRotationProfile("generic_abc"), false);
  assert.equal(isRotationTiming("generic_single"), false);
  assert.equal(isRotationTiming("generic_main_backup"), false);
  assert.equal(isRotationTiming("generic_abc"), false);
  assert.equal(decodeSubmittableRotationKey("generic_single"), null);
  assert.equal(decodeSubmittableRotationKey("generic_main_backup"), null);
  assert.equal(decodeSubmittableRotationKey("generic_abc"), null);

  assert.equal(isRotationTiming("single_24"), true);
  assert.equal(isRotationTiming({ topology: "single", shift_hours: [24] }), true);
  assert.equal(isSubmittableRotationTiming({ topology: "single", shift_hours: [24] }), true);
  assert.deepEqual(decodeSubmittableRotationKey("custom_single_24"), { topology: "single", shift_hours: [24] });

  assert.equal(isRotationTiming("main_backup_24_24"), true);
  assert.equal(isRotationTiming("auto"), true);
  assert.equal(isRotationTiming({ topology: "main_backup", shift_hours: [12.5, 11.5] }), true);
  assert.equal(decodeSubmittableRotationKey("custom_zb_12.5_11.5") !== null, true);

  assert.equal(isRotationTiming({ topology: "auto", shift_hours: [1e-7, 24] }), false);
  assert.equal(isRotationTiming({ topology: "main_backup", shift_hours: [1e-7, 24] }), false);
  assert.equal(isRotationTiming({ topology: "auto", shift_hours: [1e-6, 24] }), true);

  // 通用可编码形状与 Rust 1 分钟四舍五入下界（>= 1 分钟）严格区分：
  // 1e-6 小时 / 0.008 小时四舍五入均 < 1 分钟，允许编码往返但严禁进入求解器队列。
  for (const subMinute of [
    { topology: "auto", shift_hours: [1e-6, 24] },
    { topology: "main_backup", shift_hours: [1e-6, 24] },
    { topology: "auto", shift_hours: [0.008, 24] },
    { topology: "abc", shift_hours: [0.005, 12, 12] },
  ] as const) {
    assert.equal(isRotationTiming(subMinute), true);
    assert.deepEqual(decodeRotationKey(encodeRotationKey(subMinute)), subMinute);
    assert.equal(isSubmittableRotationTiming(subMinute), false);
    assert.equal(decodeSubmittableRotationKey(encodeRotationKey(subMinute)), null);
  }

  for (const timing of [
    { topology: "auto", shift_hours: [0.01, 23.99] },
    { topology: "auto", shift_hours: [0.5, 23.5] },
    { topology: "auto", shift_hours: [1.25, 22.75] },
    { topology: "main_backup", shift_hours: [8, 16] },
    { topology: "main_backup", shift_hours: [12.5, 11.5] },
    { topology: "abc", shift_hours: [8.25, 7.5, 8.25] },
  ] as const) {
    assert.equal(isRotationTiming(timing), true);
    assert.equal(isSubmittableRotationTiming(timing), true);
    assert.deepEqual(decodeSubmittableRotationKey(encodeRotationKey(timing)), timing);
  }
});
