import type { PlacedBox, VerificationResult } from '../data/schema';
import { formatLoadKg } from './verifier.ts';

export type SafetyAlertTier = 'pass' | 'caution' | 'danger' | 'critical';

export const SAFETY_ALERT_RANK: Record<SafetyAlertTier, number> = {
  pass: 0,
  caution: 1,
  danger: 2,
  critical: 3,
};

export interface ZeroMaxLoadViolation {
  boxId: string;
  appliedKg: number;
  maxLoadKg: number;
}

export interface CrateSafetyEvaluation {
  id: string;
  /** Physical dynamic crush ratio (loadAbove * kDynEff / maxLoadKg), or null when maxLoadKg <= 0 && loadAbove > 0. */
  physicalCrushRatio: number | null;
  appliedKg: number;
  maxLoadKg: number;
  isZeroMaxLoadViolation: boolean;
  tier: SafetyAlertTier;
  reason: string | null;
}

export interface CargoSafetySummary {
  byBoxId: Map<string, CrateSafetyEvaluation>;
  /** Highest finite physical dynamic crush ratio across crates with maxLoadKg > 0 (never polluted by 0-kg violations). */
  maxFinitePhysicalCrush: number;
  /** Physical cargo crush ratio for display: null when a 0-kg maxLoadKg violation is active, else maxFinitePhysicalCrush. */
  cargoRatio: number | null;
  isZeroMaxLoadViolation: boolean;
  zeroMaxLoadViolation: ZeroMaxLoadViolation | null;
  cargoAppliedKg: number | null;
  cargoMaxLoadKg: number | null;
  maxCargoAlertTier: SafetyAlertTier;
  maxCargoAlertReason: string | null;
  worstCrateId: string | null;
  worstFiniteCrushCrateId: string | null;
}

export interface EvaluateCargoSafetyInput {
  boxes: PlacedBox[];
  verification: VerificationResult;
  offendingSet: Set<string>;
  gradeAdvisorySet: Set<string>;
  stressActiveMode: boolean;
  isBrakeManeuver: boolean;
  isCornerManeuver: boolean;
  inertiaLayerOn: boolean;
  contHeightMm: number;
  getKDynEff: (box: PlacedBox) => number;
  getLateralClearance?: (boxId: string) => { latPlusGapMm: number; mu: number } | undefined;
}

export function formatAlertTierLabel(tier: SafetyAlertTier): string {
  if (tier === 'critical') return 'Critical';
  if (tier === 'danger') return 'Danger';
  if (tier === 'caution') return 'Caution';
  return 'Pass';
}

export function formatZeroMaxLoadTag(appliedKg: number, maxLoadKg: number): string {
  return `N/A · ${formatLoadKg(appliedKg)} kg / ${maxLoadKg} kg max`;
}

export function formatCargoBadgeDetail(params: {
  tier: SafetyAlertTier;
  reason: string | null;
  cargoRatio: number | null;
  isZeroMaxLoadViolation: boolean;
  appliedKg: number | null;
  maxLoadKg: number | null;
}): string {
  const tierLabel = formatAlertTierLabel(params.tier);
  const reasonPart = params.reason ? ` (${params.reason})` : '';
  if (params.isZeroMaxLoadViolation || params.cargoRatio === null) {
    const tag = formatZeroMaxLoadTag(params.appliedKg ?? 0, params.maxLoadKg ?? 0);
    return `${tierLabel}${reasonPart} · ${tag}`;
  }
  const pct = Math.round(params.cargoRatio * 100);
  return `${tierLabel}${reasonPart} · ${pct}% crush`;
}

export function formatBumpShockCallout(params: {
  isLeafSusp: boolean;
  kDynVertical: number;
  maxFinitePhysicalCrush: number;
  worstFiniteCrushCrateId: string | null;
  zeroMaxLoadViolation: ZeroMaxLoadViolation | null;
}): { title: string; detail: string; tone: 'crimson' | 'amber' | 'emerald' } {
  const title = params.isLeafSusp ? 'Bump Shock · Leaf 3.5Hz' : 'Bump Damped · Air 1.5Hz';
  const kDynLabel = `${params.kDynVertical.toFixed(2)}×`;

  if (params.zeroMaxLoadViolation) {
    const zv = params.zeroMaxLoadViolation;
    return {
      title,
      detail: `${zv.boxId} ${formatZeroMaxLoadTag(zv.appliedKg, zv.maxLoadKg)} · K_dyn ${kDynLabel}`,
      tone: 'crimson',
    };
  }

  const crushPct = Math.round(params.maxFinitePhysicalCrush * 100);
  const detail =
    params.worstFiniteCrushCrateId && crushPct >= 80
      ? `${params.worstFiniteCrushCrateId} ${crushPct}% crush · K_dyn ${kDynLabel}`
      : `K_dyn ${kDynLabel} · ${crushPct}% crush`;
  const tone =
    params.maxFinitePhysicalCrush >= 1.0
      ? 'crimson'
      : params.maxFinitePhysicalCrush >= 0.8
        ? 'amber'
        : 'emerald';
  return { title, detail, tone };
}

/**
 * Pass A pure physical dynamic crush & regulatory alert tier evaluator.
 * Strictly separates finite physical crush ratios (maxLoadKg > 0) from undefined
 * positive-load-on-0-kg-max violations (physicalCrushRatio = null, never substituted with 1.5).
 */
export function evaluateCargoSafety(input: EvaluateCargoSafetyInput): CargoSafetySummary {
  const {
    boxes,
    verification,
    offendingSet,
    gradeAdvisorySet,
    stressActiveMode,
    isBrakeManeuver,
    isCornerManeuver,
    inertiaLayerOn,
    contHeightMm,
    getKDynEff,
    getLateralClearance,
  } = input;

  const byBoxId = new Map<string, CrateSafetyEvaluation>();
  let maxFinitePhysicalCrush = 0;
  let maxCargoAlertTier: SafetyAlertTier = 'pass';
  let maxCargoAlertReason: string | null = null;
  let worstCrateId: string | null = null;
  let worstCrateIsZeroMaxLoad = false;
  let worstCrateZeroAppliedKg = -1;
  let worstCrateFiniteRatio = -1;
  let worstFiniteCrushCrateId: string | null = null;
  let worstFiniteAppliedKg = 0;
  let worstFiniteMaxLoadKg = 0;
  let zeroMaxLoadViolation: ZeroMaxLoadViolation | null = null;

  const safeContHeightMm = Math.max(1, contHeightMm);

  for (const box of boxes) {
    if (box.stranded) {
      byBoxId.set(box.id, {
        id: box.id,
        physicalCrushRatio: 0,
        appliedKg: 0,
        maxLoadKg: box.maxLoadKg,
        isZeroMaxLoadViolation: false,
        tier: 'pass',
        reason: null,
      });
      continue;
    }

    const loadAbove = verification.loadAboveKg[box.id] ?? 0;
    const isZeroMaxLoadViolation = box.maxLoadKg <= 0 && loadAbove > 0;
    const kDynEff = getKDynEff(box);

    const physicalCrushRatio: number | null = isZeroMaxLoadViolation
      ? null
      : stressActiveMode && box.maxLoadKg > 0
        ? (loadAbove / box.maxLoadKg) * kDynEff
        : 0;

    let tier: SafetyAlertTier;
    let reason: string | null;

    if (isZeroMaxLoadViolation) {
      tier = 'critical';
      reason = 'Crush Limit';
    } else {
      const ratio = physicalCrushRatio ?? 0;
      tier =
        ratio >= 1.2
          ? 'critical'
          : ratio >= 1.0
            ? 'danger'
            : ratio >= 0.8
              ? 'caution'
              : 'pass';
      reason = ratio >= 0.8 ? 'Crush Load' : null;
    }

    if (verification.hazmatViolation && verification.hazmatViolation.boxIds.includes(box.id)) {
      tier = 'critical';
      reason = '3PL Hazmat Policy';
    } else if (isZeroMaxLoadViolation) {
      tier = 'critical';
      reason = 'Crush Limit';
    } else if (offendingSet.has(box.id)) {
      tier = 'critical';
      reason = verification.violationType
        ? verification.violationType.replace(/_/g, ' ')
        : 'Verifier Rule';
    } else if (gradeAdvisorySet.has(box.id)) {
      const gradeTier: SafetyAlertTier = isBrakeManeuver ? 'critical' : 'danger';
      if (SAFETY_ALERT_RANK[gradeTier] > SAFETY_ALERT_RANK[tier]) {
        tier = gradeTier;
        reason = isBrakeManeuver ? 'Forward Shift' : 'Grade Advisory';
      }
    } else if (isCornerManeuver && inertiaLayerOn) {
      const unit = verification.roadSecurement.units[box.id];
      const cl = getLateralClearance?.(box.id);
      const openLat = unit ? !unit.blocking['+y'] : (cl?.latPlusGapMm ?? 0) > 50;
      const hFrac = (box.y + box.ly * 0.5) / safeContHeightMm;
      if (openLat && hFrac > 0.42 && (cl?.mu ?? 0.3) < 0.46) {
        if (SAFETY_ALERT_RANK.caution > SAFETY_ALERT_RANK[tier]) {
          tier = 'caution';
          reason = 'Lateral Tipping Risk';
        }
      }
    }

    byBoxId.set(box.id, {
      id: box.id,
      physicalCrushRatio,
      appliedKg: loadAbove,
      maxLoadKg: box.maxLoadKg,
      isZeroMaxLoadViolation,
      tier,
      reason,
    });

    if (
      isZeroMaxLoadViolation &&
      (!zeroMaxLoadViolation || loadAbove > zeroMaxLoadViolation.appliedKg)
    ) {
      zeroMaxLoadViolation = {
        boxId: box.id,
        appliedKg: loadAbove,
        maxLoadKg: box.maxLoadKg,
      };
    }

    if (physicalCrushRatio !== null && physicalCrushRatio > maxFinitePhysicalCrush) {
      maxFinitePhysicalCrush = physicalCrushRatio;
      worstFiniteCrushCrateId = box.id;
      worstFiniteAppliedKg = loadAbove;
      worstFiniteMaxLoadKg = box.maxLoadKg;
    }

    const rank = SAFETY_ALERT_RANK[tier];
    const bestRank = SAFETY_ALERT_RANK[maxCargoAlertTier];
    const finiteVal = physicalCrushRatio ?? -1;
    const isBetterWorst =
      rank > bestRank ||
      (rank === bestRank &&
        tier !== 'pass' &&
        (isZeroMaxLoadViolation
          ? !worstCrateIsZeroMaxLoad || loadAbove > worstCrateZeroAppliedKg
          : !worstCrateIsZeroMaxLoad && finiteVal > worstCrateFiniteRatio));

    if (isBetterWorst) {
      maxCargoAlertTier = tier;
      maxCargoAlertReason = reason;
      worstCrateId = box.id;
      worstCrateIsZeroMaxLoad = isZeroMaxLoadViolation;
      worstCrateZeroAppliedKg = isZeroMaxLoadViolation ? loadAbove : -1;
      worstCrateFiniteRatio = finiteVal;
    }
  }

  if (!worstCrateId && worstFiniteCrushCrateId) {
    worstCrateId = worstFiniteCrushCrateId;
  }

  const hasZeroViolation = zeroMaxLoadViolation !== null;

  return {
    byBoxId,
    maxFinitePhysicalCrush,
    cargoRatio: zeroMaxLoadViolation !== null ? null : maxFinitePhysicalCrush,
    isZeroMaxLoadViolation: hasZeroViolation,
    zeroMaxLoadViolation,
    cargoAppliedKg:
      zeroMaxLoadViolation !== null
        ? zeroMaxLoadViolation.appliedKg
        : worstFiniteCrushCrateId
          ? worstFiniteAppliedKg
          : null,
    cargoMaxLoadKg:
      zeroMaxLoadViolation !== null
        ? zeroMaxLoadViolation.maxLoadKg
        : worstFiniteCrushCrateId
          ? worstFiniteMaxLoadKg
          : null,
    maxCargoAlertTier,
    maxCargoAlertReason,
    worstCrateId,
    worstFiniteCrushCrateId,
  };
}
