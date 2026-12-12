import { manualLevelFor, maxEliteForRarity } from "@riic/arknights-domain/manual-operbox";
import type { OperBoxEntry } from "@riic/arknights-domain/types";
import { OPERATOR_CATALOG } from "./operatorPortraits.ts";
import type { SchedulePosterDocument } from "./schedule-poster-document.ts";

/** Keep manual scheduling defaults independent of poster validation and sample data. */
export function defaultPosterOperator(name: string): OperBoxEntry | undefined {
  const operator = OPERATOR_CATALOG.find(operator => operator.name === name);
  if (!operator) return;
  const elite = maxEliteForRarity(operator.rarity);
  return { id: operator.id, name, elite, level: manualLevelFor(operator.rarity, elite), rarity: operator.rarity, own: true, potential: 1 };
}

export function posterScheduledOperatorNames(doc: SchedulePosterDocument): string[] {
  const names = new Set(
    doc.draft.shifts.flatMap(shift => Object.values(shift.rooms).flatMap(room => room.operators).concat(shift.fiammettaTarget))
      .concat(doc.presentation.dormHangerOperators)
      .filter((name): name is string => Boolean(name)),
  );
  if (doc.draft.fiammettaEnabled) names.add("菲亚梅塔");
  return [...names];
}

export function posterOperators(
  doc: SchedulePosterDocument,
  fallbackOperators: readonly OperBoxEntry[] = [],
): OperBoxEntry[] {
  const seen = new Set<string>();
  const result: OperBoxEntry[] = [];
  for (const entry of [...doc.operators, ...fallbackOperators]) {
    if (seen.has(entry.name)) continue;
    seen.add(entry.name);
    result.push(structuredClone(entry));
  }
  for (const name of posterScheduledOperatorNames(doc)) {
    if (seen.has(name)) continue;
    seen.add(name);
    const fallback = defaultPosterOperator(name);
    if (fallback) result.push(fallback);
  }
  return result;
}

export function mergePosterOperatorsWithPersonalBox(
  doc: SchedulePosterDocument,
  personalBox: readonly OperBoxEntry[],
): OperBoxEntry[] {
  const seen = new Set<string>();
  const result: OperBoxEntry[] = [];
  for (const entry of personalBox) {
    if (seen.has(entry.name)) continue;
    seen.add(entry.name);
    result.push(structuredClone(entry));
  }
  const posterByName = new Map(doc.operators.map(entry => [entry.name, entry]));
  for (const name of posterScheduledOperatorNames(doc)) {
    if (seen.has(name)) continue;
    seen.add(name);
    const posterEntry = posterByName.get(name);
    if (posterEntry) {
      result.push({ ...structuredClone(posterEntry), own: false });
      continue;
    }
    const fallback = defaultPosterOperator(name);
    if (fallback) result.push({ ...fallback, own: false });
  }
  return result;
}
