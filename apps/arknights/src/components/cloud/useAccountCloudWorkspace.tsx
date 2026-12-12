"use client";

import { useCallback, useMemo, useState, type Dispatch, type SetStateAction } from "react";

import { normalizeRecycleRoomInLayout, PRESETS } from "@riic/arknights-domain/blueprint";
import type { CloudSyncStatus } from "@/cloud-sync";
import type { CloudUpload } from "@/cloud-sync-session";
import { normalizeOperboxEntries } from "@riic/arknights-domain/operbox-normalization";
import { encodeRotationKey, normalizeRotationProfile } from "@riic/arknights-domain/rotation-settings";
import type {
  BaseBlueprint,
  BoxSource,
  CloudWorkspaceData,
  OperBoxEntry,
  PresetDef,
  PublicPlanData,
  RotationProfile,
} from "@riic/arknights-domain/types";
import { CloudDataSync } from "./CloudDataSync";

export interface AccountCloudWorkspaceInput {
  userId: string | null;
  hasRestoredSession: boolean;
  hasLocalSession: boolean;
  preset: PresetDef;
  setPreset: Dispatch<SetStateAction<PresetDef>>;
  layout: BaseBlueprint;
  setLayout: Dispatch<SetStateAction<BaseBlueprint>>;
  operbox: OperBoxEntry[] | null;
  setOperbox: Dispatch<SetStateAction<OperBoxEntry[] | null>>;
  fileName: string | null;
  setFileName: Dispatch<SetStateAction<string | null>>;
  boxSource: BoxSource;
  setBoxSource: Dispatch<SetStateAction<BoxSource>>;
  layoutDirty: boolean;
  setLayoutDirty: Dispatch<SetStateAction<boolean>>;
  layoutSource: "local" | "skland";
  setLayoutSource: Dispatch<SetStateAction<"local" | "skland">>;
  localLayoutBackup: BaseBlueprint | null;
  setLocalLayoutBackup: Dispatch<SetStateAction<BaseBlueprint | null>>;
  rotationProfile: RotationProfile;
  setRotationProfile: Dispatch<SetStateAction<RotationProfile>>;
  rotationSelection?: string;
  setRotationSelection?: Dispatch<SetStateAction<string>>;
  fiammettaEnabled: boolean;
  setFiammettaEnabled: Dispatch<SetStateAction<boolean>>;
  result: PublicPlanData | null;
  setResult: Dispatch<SetStateAction<PublicPlanData | null>>;
  onLegacyResultRejected?: () => void;
  activeShift: number;
  setActiveShift: Dispatch<SetStateAction<number>>;
}

export function useAccountCloudWorkspace(value: AccountCloudWorkspaceInput | null) {
  // The client flag and the Turbopack alias use the same build-time environment value.
  // This implementation is therefore selected only when the input is present.
  const input = value as AccountCloudWorkspaceInput;
  const {
    setActiveShift,
    setBoxSource,
    setFiammettaEnabled,
    setFileName,
    setLayout,
    setLayoutDirty,
    setLayoutSource,
    setLocalLayoutBackup,
    setOperbox,
    setPreset,
    setResult,
    onLegacyResultRejected,
    setRotationProfile,
    setRotationSelection,
  } = input;
  const [cloudWorkspaceData, setCloudWorkspaceData] = useState<CloudWorkspaceData | null>(null);
  const [cloudSyncStatus, setCloudSyncStatus] = useState<CloudSyncStatus>("idle");
  const [refreshKey, setRefreshKey] = useState(0);
  const workspace = useMemo(() => ({
    state: {
      presetLabel: input.preset.label,
      layout: input.layout,
      sourceName: input.fileName,
      boxSource: input.boxSource,
      layoutDirty: input.layoutDirty,
      layoutSource: input.layoutSource,
      localLayoutBackup: input.localLayoutBackup,
      rotationProfile: (input.rotationSelection ?? input.rotationProfile) as RotationProfile,
      fiammettaEnabled: input.fiammettaEnabled,
      activeShift: input.activeShift,
    },
    operbox: input.boxSource === "maa" ? input.operbox : null,
    result: input.boxSource === "maa" ? input.result : null,
  }), [input.activeShift, input.boxSource, input.fiammettaEnabled, input.fileName, input.layout, input.layoutDirty, input.layoutSource, input.localLayoutBackup, input.operbox, input.preset.label, input.result, input.rotationProfile, input.rotationSelection]);

  const applyWorkspace = useCallback((cloud: CloudWorkspaceData): CloudUpload | void => {
    if (!cloud.exists || !cloud.state) return;
    const state = cloud.state;
    const nextPreset = PRESETS.find((item) => item.label === state.presetLabel) ?? PRESETS[0];
    const nextLayout = normalizeRecycleRoomInLayout(state.layout);
    const nextOperbox = cloud.operbox ? normalizeOperboxEntries(cloud.operbox) : null;
    const nextLocalLayoutBackup = state.localLayoutBackup ? normalizeRecycleRoomInLayout(state.localLayoutBackup) : null;
    const autoHours = cloud.result?.schedule.rotation_mode === "auto_rotation"
      ? cloud.result.schedule.auto_metadata?.timing?.shift_hours
      : undefined;
    const nextRotationProfile: RotationProfile = setRotationSelection
      ? (autoHours?.length === 2
        ? (autoHours[0] === 24 && autoHours[1] === 24
          ? "auto"
          : encodeRotationKey({ topology: "auto", shift_hours: autoHours }))
        : state.rotationProfile) as RotationProfile
      : normalizeRotationProfile(state.rotationProfile);
    const nextActiveShift = cloud.result ? state.activeShift : 0;

    setPreset(nextPreset);
    setLayout(nextLayout);
    setOperbox(nextOperbox);
    setFileName(state.sourceName);
    setBoxSource(state.boxSource);
    setLayoutDirty(state.layoutDirty);
    setLayoutSource(state.layoutSource);
    setLocalLayoutBackup(nextLocalLayoutBackup);
    if (setRotationSelection) {
      setRotationSelection(nextRotationProfile);
    } else {
      setRotationProfile(nextRotationProfile);
    }
    setFiammettaEnabled(state.fiammettaEnabled);
    setResult(cloud.result);
    if (cloud.resultStatus === "legacy_recalculation_required" && !cloud.result) {
      onLegacyResultRejected?.();
    }
    setActiveShift(nextActiveShift);
    setCloudWorkspaceData(cloud);
    return {
      state: {
        presetLabel: nextPreset.label,
        layout: nextLayout,
        sourceName: state.sourceName,
        boxSource: state.boxSource,
        layoutDirty: state.layoutDirty,
        layoutSource: state.layoutSource,
        localLayoutBackup: nextLocalLayoutBackup,
        rotationProfile: nextRotationProfile,
        fiammettaEnabled: state.fiammettaEnabled,
        activeShift: nextActiveShift,
      },
      operbox: state.boxSource === "maa" ? nextOperbox : null,
      result: state.boxSource === "maa" ? cloud.result : null,
    };
  }, [
    onLegacyResultRejected,
    setActiveShift,
    setBoxSource,
    setFiammettaEnabled,
    setFileName,
    setLayout,
    setLayoutDirty,
    setLayoutSource,
    setLocalLayoutBackup,
    setOperbox,
    setPreset,
    setResult,
    setRotationProfile,
    setRotationSelection,
  ]);

  const handleWorkspaceChanged = useCallback((cloud: CloudWorkspaceData | null) => {
    setCloudWorkspaceData(cloud);
  }, []);

  return {
    cloudWorkspaceData,
    cloudSyncStatus,
    applyWorkspace,
    refreshCloudData: () => setRefreshKey((current) => current + 1),
    syncElement: input.hasRestoredSession ? (
      <CloudDataSync
        key={input.userId ?? "anonymous"}
        userId={input.userId}
        hasLocalSession={input.hasLocalSession}
        workspace={workspace}
        refreshKey={refreshKey}
        onApply={applyWorkspace}
        onWorkspaceChanged={handleWorkspaceChanged}
        onStatusChanged={setCloudSyncStatus}
      />
    ) : null,
  };
}
