import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_USER_SETTINGS,
  loadUserSettings,
  persistUserSettings,
  USER_SETTINGS_STORAGE_KEY,
  type UserSettings,
} from "./user-settings.ts";

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: (key) => { values.delete(key); },
    clear: () => { values.clear(); },
    key: (index) => [...values.keys()][index] ?? null,
    get length() { return values.size; },
  };
}

test("invalid or unknown stored settings do not overwrite defaults", () => {
  const storage = memoryStorage();
  for (const value of [null, [], { showImages: "false", showFloatingAgent: "false", imageExportScope: "invalid", unknown: true }]) {
    storage.setItem(USER_SETTINGS_STORAGE_KEY, JSON.stringify(value));
    assert.deepEqual(loadUserSettings(storage), DEFAULT_USER_SETTINGS);
  }
});

test("user settings persist and fall back to defaults", () => {
  const storage = memoryStorage();
  assert.deepEqual(loadUserSettings(storage), DEFAULT_USER_SETTINGS);
  const settings: UserSettings = {
    strictMaaOperatorOrder: false,
    showProgressionRecalculate: false,
    showManualScheduleEdit: false,
    showMower: true,
    highlightNoLayoutSkill: true,
    scheduleViewControl: "select",
    linkShiftViewControl: false,
    shiftViewControl: "select",
    imageExportScope: "all",
    loadEnglishResources: false,
    skillPagination: "manual",
    showFeedback: false,
    showImages: false,
    allowReplacementOperatorSort: true,
    showFloatingAgent: false,
  };
  persistUserSettings(storage, settings);
  assert.equal(storage.getItem(USER_SETTINGS_STORAGE_KEY), JSON.stringify(settings));
  assert.deepEqual(loadUserSettings(storage), settings);

  const legacy = JSON.stringify({ ...settings, recyclingRoomLevel: 2 });
  storage.setItem(USER_SETTINGS_STORAGE_KEY, legacy);
  assert.deepEqual(loadUserSettings(storage), settings);
  assert.equal(storage.getItem(USER_SETTINGS_STORAGE_KEY), legacy);
});
