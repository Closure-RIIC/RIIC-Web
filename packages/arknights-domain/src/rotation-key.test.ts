import assert from "node:assert/strict";
import test from "node:test";

import { decodeRotationKey, encodeRotationKey, rotationShiftCountFromKey } from "./rotation-settings.ts";

test("named profiles round-trip unchanged", () => {
  for (const key of ["single_24", "abc_12_6_6", "main_backup_12_12", "main_backup_24_24", "fiammetta_8_8_4_4", "abyssal_7_5_7_5", "auto"]) {
    assert.equal(encodeRotationKey(key), key);
    assert.equal(decodeRotationKey(key), key);
  }
  assert.equal(rotationShiftCountFromKey("single_24"), 1);
  assert.equal(rotationShiftCountFromKey("abc_12_6_6"), 3);
  assert.equal(rotationShiftCountFromKey("main_backup_24_24"), 2);
  assert.equal(rotationShiftCountFromKey("auto"), 2);
  // 四班专用 profile 也按实际班次数返回
  assert.equal(rotationShiftCountFromKey("fiammetta_8_8_4_4"), 4);
  assert.equal(rotationShiftCountFromKey("abyssal_7_5_7_5"), 4);
});

test("custom and explicit auto timings encode to compact keys and decode back", () => {
  assert.equal(encodeRotationKey({ topology: "single", shift_hours: [24] }), "custom_single_24");
  assert.deepEqual(decodeRotationKey("custom_single_24"), { topology: "single", shift_hours: [24] });
  assert.equal(rotationShiftCountFromKey("custom_single_24"), 1);
  assert.equal(encodeRotationKey({ topology: "main_backup", shift_hours: [16, 8] }), "custom_zb_16_8");
  assert.equal(encodeRotationKey({ topology: "abc", shift_hours: [6, 12, 6] }), "custom_abc_6_12_6");
  assert.equal(encodeRotationKey({ topology: "auto", shift_hours: [24, 24] }), "auto_24_24");
  assert.equal(encodeRotationKey({ topology: "auto", shift_hours: [16, 8] }), "auto_16_8");

  assert.equal(encodeRotationKey({ topology: "main_backup", shift_hours: [12.5, 11.5] }), "custom_zb_12.5_11.5");
  assert.equal(encodeRotationKey({ topology: "abc", shift_hours: [8.5, 7.5, 8] }), "custom_abc_8.5_7.5_8");
  assert.deepEqual(decodeRotationKey("custom_zb_16_8"), { topology: "main_backup", shift_hours: [16, 8] });
  assert.deepEqual(decodeRotationKey("custom_zb_12.5_11.5"), { topology: "main_backup", shift_hours: [12.5, 11.5] });
  assert.deepEqual(decodeRotationKey("custom_abc_6_12_6"), { topology: "abc", shift_hours: [6, 12, 6] });
  assert.deepEqual(decodeRotationKey("custom_abc_8.5_7.5_8"), { topology: "abc", shift_hours: [8.5, 7.5, 8] });
  assert.deepEqual(decodeRotationKey("auto_24_24"), { topology: "auto", shift_hours: [24, 24] });
  assert.deepEqual(decodeRotationKey("auto_16_8"), { topology: "auto", shift_hours: [16, 8] });
  assert.deepEqual(decodeRotationKey("auto_12.5_11.5"), { topology: "auto", shift_hours: [12.5, 11.5] });
  assert.equal(encodeRotationKey({ topology: "auto", shift_hours: [1e-7, 24] }), "auto_0.0000001_24");
  assert.deepEqual(decodeRotationKey("auto_0.0000001_24"), { topology: "auto", shift_hours: [1e-7, 24] });

  assert.equal(rotationShiftCountFromKey("custom_zb_16_8"), 2);
  assert.equal(rotationShiftCountFromKey("custom_abc_6_12_6"), 3);
  assert.equal(rotationShiftCountFromKey("auto_24_24"), 2);
  assert.equal(rotationShiftCountFromKey("auto_16_8"), 2);
});

test("cycle validity is checked separately from shape", () => {
  // 形状合法、周期不合法：解析仍然成功，由 validateCustomRotation 判定。
  assert.deepEqual(decodeRotationKey("custom_zb_10_10"), { topology: "main_backup", shift_hours: [10, 10] });
  assert.deepEqual(decodeRotationKey("custom_abc_8_6_6"), { topology: "abc", shift_hours: [8, 6, 6] });
});

test("malformed custom and auto keys are rejected", () => {
  // 班次数与拓扑不符
  assert.equal(decodeRotationKey("custom_zb_12_12_12"), null);
  assert.equal(decodeRotationKey("custom_abc_12_12"), null);
  assert.equal(decodeRotationKey("auto_24"), null);
  assert.equal(decodeRotationKey("auto_24_24_24"), null);
  // 非正数 / 非法数字
  assert.equal(decodeRotationKey("custom_zb_0_24"), null);
  assert.equal(decodeRotationKey("custom_zb_12_x"), null);
  assert.equal(decodeRotationKey("auto_0_24"), null);
  assert.equal(decodeRotationKey("auto_12_x"), null);
  assert.equal(decodeRotationKey("auto_rotation"), null);
  assert.equal(decodeRotationKey("auto_"), null);
  // 未知前缀 / 拓扑
  assert.equal(decodeRotationKey("custom_xx_12_12"), null);
  assert.equal(decodeRotationKey("nonsense"), null);
  assert.equal(decodeRotationKey("custom_zb"), null);
});
