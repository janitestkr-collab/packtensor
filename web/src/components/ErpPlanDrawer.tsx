import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, RotateCcw, X } from 'lucide-react';
import {
  BlockingDirection,
  CabType,
  FuelPct,
  GradeComparisonEntry,
  GradeProfileId,
  LoadingStep,
  MinerId,
  PackingScenario,
  ReferenceFreightRates,
  StandaloneAxleOverloadReceipt,
  StandaloneHazmatReceipt,
  VehicleDynamicsReport,
} from '../data/schema';
import {
  ERP_FORMAT_ORDER,
  ERP_SAMPLES,
  ErpFormatId,
  loadingStepsToCsv,
  parseErpPayload,
  triggerFileDownload,
} from '../engine/erp';
import {
  evaluateGradeProfiles,
  formatMaterialLabel,
  verifyRawLayout,
} from '../engine/verifier';
import {
  BRIDGE_GROUP_ORDER,
  GRADE_ORDER,
  carbonSavings,
  evaluateDriveCycle,
} from '../engine/vehicleDynamics';

export type ErpPlanTab = 'plan' | 'erp' | 'vehicle';

interface ErpPlanDrawerProps {
  open: boolean;
  onClose: () => void;
  scenario: PackingScenario;
  activeMiner: MinerId;
  referenceRates: ReferenceFreightRates;
  standaloneAxleOverload: StandaloneAxleOverloadReceipt | null;
  standaloneHazmat: StandaloneHazmatReceipt | null;
  loadingStepLimit: number | null;
  onLoadingStepLimitChange: (limit: number | null) => void;
}

const GRADE_LABELS: Record<GradeProfileId, string> = {
  flat_interstate: 'Flat 0%',
  i80_donner_pass: 'I-80 Donner 6%',
  i70_eisenhower: 'I-70 Eisenhower 7%',
  i80_donner_pass_east: 'I-80 East 7.5%',
};

const BRIDGE_GROUP_NOTES: Record<string, string> = {
  '1-5': 'Overall',
  '2-5': 'Inner',
  '2-3': 'Drive',
  '4-5': 'Trailer',
};

const LANE_LABELS: Record<string, string> = {
  FBX01: 'FBX01 China / USWC',
  FBX03: 'FBX03 China / USEC',
  FBX11: 'FBX11 China / N. Europe',
  WCI: 'Drewry WCI Composite',
};

const BLOCKING_DIRS: BlockingDirection[] = ['-x', '+x', '-y', '+y'];

export const ErpPlanDrawer: React.FC<ErpPlanDrawerProps> = ({
  open,
  onClose,
  scenario,
  activeMiner,
  referenceRates,
  standaloneAxleOverload,
  standaloneHazmat,
  loadingStepLimit,
  onLoadingStepLimitChange,
}) => {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const pressedOutsideRef = useRef<boolean>(false);

  const [activeTab, setActiveTab] = useState<ErpPlanTab>('plan');
  const [cabType, setCabType] = useState<CabType>('day_cab');
  const [fuelPct, setFuelPct] = useState<FuelPct>(100);
  const [gradeProfile, setGradeProfile] = useState<GradeProfileId>('flat_interstate');
  const [laneKm, setLaneKm] = useState<number>(1000);
  const [fleetMpg, setFleetMpg] = useState<number>(7);
  const [erpFormat, setErpFormat] = useState<ErpFormatId>('edi204');
  const [erpPayload, setErpPayload] = useState<string>(ERP_SAMPLES.edi204.payload);

  const laneKeys = useMemo(() => Object.keys(referenceRates.ranges), [referenceRates]);
  const [selectedLane, setSelectedLane] = useState<string>(laneKeys[0] ?? 'FBX01');
  const defaultMidRate = useMemo(() => {
    const r = referenceRates.ranges[laneKeys[0] ?? 'FBX01'] ?? [2127, 6500];
    return Math.round((r[0] + r[1]) / 2);
  }, [referenceRates, laneKeys]);
  const [customRateUsd, setCustomRateUsd] = useState<number>(defaultMidRate);
  const [shipmentsPerWeek, setShipmentsPerWeek] = useState<number>(1);

  const effectiveMinerId: MinerId = activeMiner === 'cheater' ? 'beam_lns' : activeMiner;
  const activeSubmission = scenario.miners[effectiveMinerId];
  const steps: LoadingStep[] = activeSubmission.loadingSequence;
  const totalSteps = steps.length;
  const currentStepCount =
    loadingStepLimit === null ? totalSteps : Math.max(1, Math.min(totalSteps, loadingStepLimit));
  const currentStep: LoadingStep | null =
    totalSteps > 0 ? (steps[currentStepCount - 1] ?? null) : null;

  // Deterministic Class-8 vehicle dynamics: SSOT for Day Cab, exact Python-parity live recompute for Sleeper Cab
  const vehicleReport: VehicleDynamicsReport | null = useMemo(() => {
    const ssotVd = activeSubmission.vehicleDynamics ?? scenario.vehicleDynamics;
    if (cabType === 'day_cab' && ssotVd) {
      return ssotVd;
    }
    const rawRes = verifyRawLayout(scenario.manifest, activeSubmission.rawLayout);
    if (!rawRes.valid && !rawRes.vehicle_dynamics) {
      return ssotVd;
    }
    return evaluateDriveCycle(
      scenario.manifest,
      activeSubmission.rawLayout,
      rawRes,
      scenario.manifest.suspension ?? 'air_ride',
      cabType,
    );
  }, [activeSubmission, scenario, cabType]);

  const activeFuelState = vehicleReport
    ? fuelPct === 100
      ? vehicleReport.fuel_states.departure
      : vehicleReport.fuel_states.arrival
    : null;

  // Live Corridor Grade comparison (SSOT for Winner C, exact Python-parity recompute for A/B)
  const gradeProfilesMap: Record<GradeProfileId, GradeComparisonEntry> = useMemo(() => {
    if (effectiveMinerId === 'beam_lns' && scenario.gradeProfiles) {
      return scenario.gradeProfiles;
    }
    return evaluateGradeProfiles(scenario.manifest, activeSubmission.rawLayout);
  }, [effectiveMinerId, scenario, activeSubmission.rawLayout]);

  const activeGrade = gradeProfilesMap[gradeProfile];
  const flatGrade = gradeProfilesMap.flat_interstate;
  const gradeLashDelta = activeGrade.forward_lashing_daN - flatGrade.forward_lashing_daN;

  // Live EPA SmartWay (10.180 kg CO2/gal TTW) & GLEC-style WTW (1.20x) carbon calculator
  const totalManifestPayloadKg = useMemo(
    () => scenario.manifest.boxes.reduce((acc, b) => acc + b.kg, 0),
    [scenario.manifest.boxes],
  );
  const carbonReport = useMemo(() => {
    const safeKm = Number.isFinite(laneKm) && laneKm > 0 ? Math.min(laneKm, 100000) : null;
    const safeMpg = Number.isFinite(fleetMpg) && fleetMpg > 0 ? Math.min(fleetMpg, 100) : null;
    if (safeKm === null || safeMpg === null || totalManifestPayloadKg <= 0) {
      return null;
    }
    return carbonSavings(
      scenario.miners.baseline_ffd.ssotTrucks,
      scenario.miners.beam_lns.ssotTrucks,
      totalManifestPayloadKg,
      safeKm,
      safeMpg,
    );
  }, [
    laneKm,
    fleetMpg,
    totalManifestPayloadKg,
    scenario.miners.baseline_ffd.ssotTrucks,
    scenario.miners.beam_lns.ssotTrucks,
  ]);

  // Live strict ERP parser preview matching `subnet/packtensor/erp.py`
  const erpResult = useMemo(() => {
    try {
      return { ok: true as const, manifest: parseErpPayload(erpFormat, erpPayload) };
    } catch (err) {
      return {
        ok: false as const,
        error: err instanceof Error ? err.message : 'Unable to parse ERP payload',
      };
    }
  }, [erpFormat, erpPayload]);

  // Native <dialog> modal lifecycle (showModal, Escape, focus restoration)
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open) {
      openerRef.current = document.activeElement as HTMLElement | null;
      if (!dialog.open) {
        dialog.showModal();
      }
      closeBtnRef.current?.focus();
    } else {
      if (dialog.open) {
        dialog.close();
      }
      if (openerRef.current && document.contains(openerRef.current)) {
        openerRef.current.focus();
      }
      openerRef.current = null;
    }
  }, [open]);

  const isPointerOutside = (e: React.PointerEvent<HTMLDialogElement>): boolean => {
    const dialog = dialogRef.current;
    if (!dialog) return false;
    const r = dialog.getBoundingClientRect();
    return (
      e.clientX < r.left ||
      e.clientX > r.right ||
      e.clientY < r.top ||
      e.clientY > r.bottom
    );
  };

  const handleSelectSample = (fmt: ErpFormatId) => {
    setErpFormat(fmt);
    setErpPayload(ERP_SAMPLES[fmt].payload);
  };

  const handleLaneChange = (lane: string) => {
    setSelectedLane(lane);
    const range = referenceRates.ranges[lane];
    if (range) {
      setCustomRateUsd(Math.round((range[0] + range[1]) / 2));
    }
  };

  const handleExportCsv = () => {
    if (steps.length === 0) return;
    const csv = loadingStepsToCsv(steps);
    triggerFileDownload(
      `packtensor-${scenario.id}-${effectiveMinerId}-loading-plan.csv`,
      csv,
      'text/csv;charset=utf-8',
    );
  };

  const handleExportJson = () => {
    if (steps.length === 0) return;
    const payload = JSON.stringify(
      {
        scenario: scenario.id,
        container_mm: scenario.manifest.container,
        solver: activeSubmission.name,
        total_steps: steps.length,
        total_lashing_daN: activeSubmission.totalLashingDaN,
        loading_sequence: steps,
      },
      null,
      2,
    );
    triggerFileDownload(
      `packtensor-${scenario.id}-${effectiveMinerId}-loading-plan.json`,
      payload,
      'application/json;charset=utf-8',
    );
  };

  const baselineTrucks = scenario.miners.baseline_ffd.ssotTrucks;
  const winnerTrucks = scenario.miners.beam_lns.ssotTrucks;
  const savedTrucksPerLoad = Math.max(0, baselineTrucks - winnerTrucks);
  const safeRate = Number.isFinite(customRateUsd) && customRateUsd >= 0 ? customRateUsd : 0;
  const safeFreq = Number.isFinite(shipmentsPerWeek) && shipmentsPerWeek >= 1 ? shipmentsPerWeek : 1;
  const perShipmentDelta = savedTrucksPerLoad * safeRate;
  const weeklyDelta = perShipmentDelta * safeFreq;
  const selectedRange = referenceRates.ranges[selectedLane] ?? [2127, 6500];

  return (
    <dialog
      ref={dialogRef}
      className="proof-dialog erp-dialog"
      aria-labelledby="erp-plan-title"
      {...({ closedby: 'any' } as Record<string, string>)}
      onClose={() => {
        if (open) onClose();
      }}
      onPointerDown={(e) => {
        pressedOutsideRef.current = isPointerOutside(e);
      }}
      onPointerUp={(e) => {
        if (pressedOutsideRef.current && isPointerOutside(e)) {
          onClose();
        }
        pressedOutsideRef.current = false;
      }}
    >
      <div className="proof-sheet">
        <header className="proof-sheet__header">
          <div className="proof-sheet__heading">
            <h2 id="erp-plan-title" className="proof-sheet__title">
              ERP &amp; Loading Plan
            </h2>
            <span className="proof-sheet__scenario">{scenario.shortLabel}</span>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="proof-close-btn"
            aria-label="Close ERP and loading plan sheet"
            onClick={onClose}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        <div className="erp-tabs-bar">
          <div className="erp-tabs" role="tablist" aria-label="ERP and loading plan views">
            <button
              type="button"
              role="tab"
              id="tab-forklift-plan"
              aria-selected={activeTab === 'plan'}
              aria-controls="panel-forklift-plan"
              className="erp-tab-btn"
              onClick={() => setActiveTab('plan')}
            >
              Forklift Loading Plan
            </button>
            <button
              type="button"
              role="tab"
              id="tab-erp-sandbox"
              aria-selected={activeTab === 'erp'}
              aria-controls="panel-erp-sandbox"
              className="erp-tab-btn"
              onClick={() => setActiveTab('erp')}
            >
              ERP Import &amp; Freight
            </button>
            <button
              type="button"
              role="tab"
              id="tab-vehicle-drive"
              aria-selected={activeTab === 'vehicle'}
              aria-controls="panel-vehicle-drive"
              className="erp-tab-btn"
              onClick={() => setActiveTab('vehicle')}
            >
              Vehicle &amp; Drive
            </button>
          </div>
        </div>

        <div className="proof-sheet__body">
          {activeTab === 'plan' ? (
            <div
              id="panel-forklift-plan"
              role="tabpanel"
              aria-labelledby="tab-forklift-plan"
              className="erp-panel"
            >
              <section className="proof-section">
                <div className="proof-section__head">
                  <h3 className="proof-section__title">
                    Topological forklift order ({activeSubmission.name})
                  </h3>
                  <span className="proof-status proof-status--emerald mono">
                    Step {currentStepCount}/{totalSteps}
                  </span>
                </div>

                {activeMiner === 'cheater' && (
                  <p className="erp-note">
                    Adversarial Cheater layouts are rejected; previewing verified Beam + LNS
                    loading plan.
                  </p>
                )}

                <div className="stepper-controls">
                  <button
                    type="button"
                    className="stepper-icon-btn"
                    aria-label="Previous loading step"
                    disabled={currentStepCount <= 1}
                    onClick={() => onLoadingStepLimitChange(Math.max(1, currentStepCount - 1))}
                  >
                    <ChevronLeft size={15} aria-hidden="true" />
                  </button>

                  <input
                    id="forklift-step-slider"
                    className="stepper-slider"
                    type="range"
                    aria-label="Forklift loading step"
                    min={1}
                    max={Math.max(1, totalSteps)}
                    value={currentStepCount}
                    onChange={(e) => onLoadingStepLimitChange(Number(e.target.value))}
                  />

                  <button
                    type="button"
                    className="stepper-icon-btn"
                    aria-label="Next loading step"
                    disabled={currentStepCount >= totalSteps}
                    onClick={() =>
                      onLoadingStepLimitChange(Math.min(totalSteps, currentStepCount + 1))
                    }
                  >
                    <ChevronRight size={15} aria-hidden="true" />
                  </button>

                  <button
                    type="button"
                    className="stepper-reset-btn"
                    disabled={loadingStepLimit === null || currentStepCount === totalSteps}
                    onClick={() => onLoadingStepLimitChange(null)}
                  >
                    <RotateCcw size={12} aria-hidden="true" />
                    <span>All</span>
                  </button>
                </div>

                {currentStep && (
                  <div className="step-focus-summary">
                    <div className="step-focus-row">
                      <span className="step-focus-key">Active unit</span>
                      <span className="step-focus-val mono">
                        {currentStep.box_id} (Stop {currentStep.stop_seq})
                      </span>
                    </div>
                    <div className="step-focus-row">
                      <span className="step-focus-key">Placement (mm)</span>
                      <span className="step-focus-val mono">
                        pos [{currentStep.pos_mm.join(', ')}] / size [
                        {currentStep.size_mm.join('×')}]
                      </span>
                    </div>
                    <div className="step-focus-row">
                      <span className="step-focus-key">Blocking faces</span>
                      <span className="blocking-chip-group mono">
                        {BLOCKING_DIRS.map((dir) => (
                          <span
                            key={dir}
                            className={`blocking-chip ${
                              currentStep.blocking[dir]
                                ? 'blocking-chip--locked'
                                : 'blocking-chip--open'
                            }`}
                          >
                            {dir}
                          </span>
                        ))}
                      </span>
                    </div>
                    <div className="step-focus-row">
                      <span className="step-focus-key">Lashing &amp; cumulative mass</span>
                      <span className="step-focus-val mono">
                        {currentStep.lashing_daN} daN / {currentStep.cumulative_kg.toLocaleString()}{' '}
                        kg
                      </span>
                    </div>
                  </div>
                )}

                <div className="erp-export-row">
                  <button type="button" className="erp-export-btn" onClick={handleExportCsv}>
                    <Download size={13} aria-hidden="true" />
                    <span>Export CSV</span>
                  </button>
                  <button type="button" className="erp-export-btn" onClick={handleExportJson}>
                    <Download size={13} aria-hidden="true" />
                    <span>Export JSON</span>
                  </button>
                </div>
              </section>

              <section className="proof-section">
                <div className="proof-section__head">
                  <h3 className="proof-section__title">Loading sequence table</h3>
                  <span className="erp-sub-metric mono">
                    Total lashing {activeSubmission.totalLashingDaN.toLocaleString()} daN
                  </span>
                </div>

                <div className="step-list" role="list" aria-label="Forklift loading steps">
                  {steps.map((st) => {
                    const isCurrent = st.step === currentStepCount;
                    const isLoaded = st.step <= currentStepCount;
                    const lockedFaces = BLOCKING_DIRS.filter((d) => st.blocking[d]).join(' ');
                    return (
                      <button
                        key={st.step}
                        type="button"
                        role="listitem"
                        className={`step-row ${
                          isCurrent
                            ? 'step-row--current'
                            : isLoaded
                              ? 'step-row--loaded'
                              : 'step-row--pending'
                        }`}
                        onClick={() => onLoadingStepLimitChange(st.step)}
                      >
                        <span className="step-row__idx mono">#{st.step}</span>
                        <span className="step-row__id mono">{st.box_id}</span>
                        <span className="step-row__stop mono">S{st.stop_seq}</span>
                        <span className="step-row__block mono">{lockedFaces || 'open'}</span>
                        <span className="step-row__lash mono">{st.lashing_daN} daN</span>
                        <span className="step-row__kg mono">
                          {st.cumulative_kg.toLocaleString()} kg
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>
            </div>
          ) : activeTab === 'erp' ? (
            <div
              id="panel-erp-sandbox"
              role="tabpanel"
              aria-labelledby="tab-erp-sandbox"
              className="erp-panel"
            >
              {/* Section 1: Real ERP Import & Strict Client Parser */}
              <section className="proof-section">
                <div className="proof-section__head">
                  <h3 className="proof-section__title">Real ERP payload import</h3>
                  <span
                    className={`proof-status ${
                      erpResult.ok ? 'proof-status--emerald' : 'proof-status--crimson'
                    }`}
                  >
                    {erpResult.ok ? `Parsed ${erpResult.manifest.totalUnits} units` : 'Schema error'}
                  </span>
                </div>

                <div className="erp-sample-bar" role="group" aria-label="Pre-loaded ERP samples">
                  {ERP_FORMAT_ORDER.map((fmt) => (
                    <button
                      key={fmt}
                      type="button"
                      className="erp-sample-pill"
                      aria-pressed={erpFormat === fmt}
                      onClick={() => handleSelectSample(fmt)}
                    >
                      {ERP_SAMPLES[fmt].shortLabel}
                    </button>
                  ))}
                </div>

                <p className="erp-note">
                  Source sample: <code className="mono">{ERP_SAMPLES[erpFormat].sourceFile}</code>{' '}
                  (strict parser matching <code className="mono">erp.py</code>, zero dimension
                  guessing).
                </p>

                <label className="sr-only" htmlFor="erp-payload-editor">
                  ERP payload text
                </label>
                <textarea
                  id="erp-payload-editor"
                  className="erp-textarea mono"
                  rows={6}
                  spellCheck={false}
                  value={erpPayload}
                  onChange={(e) => setErpPayload(e.target.value)}
                />

                {erpResult.ok ? (
                  <div className="erp-preview">
                    <div className="step-focus-row">
                      <span className="step-focus-key">Shipment &amp; equipment</span>
                      <span className="step-focus-val mono">
                        {erpResult.manifest.name} ({erpResult.manifest.equipmentLabel})
                      </span>
                    </div>
                    <div className="step-focus-row">
                      <span className="step-focus-key">Container envelope</span>
                      <span className="step-focus-val mono">
                        {erpResult.manifest.container.join('×')} mm
                        {erpResult.manifest.reeferMaxLoadHeightMm
                          ? ` (Red line ${erpResult.manifest.reeferMaxLoadHeightMm} mm)`
                          : ''}
                      </span>
                    </div>
                    <div className="step-focus-row">
                      <span className="step-focus-key">Parsed manifest totals</span>
                      <span className="step-focus-val mono">
                        {erpResult.manifest.totalUnits} units,{' '}
                        {erpResult.manifest.totalMassKg.toLocaleString()} kg,{' '}
                        {erpResult.manifest.stopCount} stops
                      </span>
                    </div>

                    <div className="erp-parsed-list" role="list" aria-label="Parsed ERP units">
                      {erpResult.manifest.boxes.map((b) => (
                        <div key={b.id} className="erp-parsed-row mono" role="listitem">
                          <span className="erp-parsed-row__id">{b.id}</span>
                          <span>{b.size.join('×')} mm</span>
                          <span>{b.kg} kg</span>
                          <span>S{b.stop_seq ?? 1}</span>
                          <span>{formatMaterialLabel(b.material)}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="erp-error" role="alert">
                    {erpResult.error}
                  </div>
                )}
              </section>

              {/* Section 2: User-Editable Reference Freight Rate Calculator */}
              <section className="proof-section">
                <div className="proof-section__head">
                  <h3 className="proof-section__title">User-editable freight rate calculator</h3>
                  <span className="proof-status proof-status--muted">Illustrative only</span>
                </div>

                <p className="erp-note">
                  Reference index (user-editable, illustrative only, not live quotes). Source
                  ranges from Freightos FBX and Drewry WCI ({referenceRates.unit}).
                </p>

                <div className="freight-lanes" role="group" aria-label="Reference freight lanes">
                  {laneKeys.map((lane) => {
                    const [lo, hi] = referenceRates.ranges[lane];
                    return (
                      <button
                        key={lane}
                        type="button"
                        className="freight-lane-btn"
                        aria-pressed={selectedLane === lane}
                        onClick={() => handleLaneChange(lane)}
                      >
                        <span className="freight-lane-btn__code">{LANE_LABELS[lane] ?? lane}</span>
                        <span className="freight-lane-btn__range mono">
                          ${lo.toLocaleString()} to ${hi.toLocaleString()}
                        </span>
                      </button>
                    );
                  })}
                </div>

                <div className="freight-inputs">
                  <label className="freight-field" htmlFor="freight-rate-input">
                    <span className="freight-field__label">
                      Your rate ({referenceRates.unit})
                    </span>
                    <input
                      id="freight-rate-input"
                      type="number"
                      min={0}
                      max={100000}
                      step={50}
                      className="freight-input mono"
                      value={customRateUsd}
                      onChange={(e) => setCustomRateUsd(Number(e.target.value))}
                    />
                  </label>

                  <label className="freight-field" htmlFor="freight-freq-input">
                    <span className="freight-field__label">Shipments / week</span>
                    <input
                      id="freight-freq-input"
                      type="number"
                      min={1}
                      max={500}
                      step={1}
                      className="freight-input mono"
                      value={shipmentsPerWeek}
                      onChange={(e) => setShipmentsPerWeek(Math.max(1, Number(e.target.value)))}
                    />
                  </label>
                </div>

                <div className="step-focus-summary">
                  <div className="step-focus-row">
                    <span className="step-focus-key">Active scenario consolidation</span>
                    <span className="step-focus-val mono">
                      {baselineTrucks} trucks (FFD) → {winnerTrucks} truck (Beam + LNS)
                    </span>
                  </div>
                  <div className="step-focus-row">
                    <span className="step-focus-key">Illustrative container delta</span>
                    <span className="step-focus-val step-focus-val--emerald mono">
                      ${perShipmentDelta.toLocaleString()} / shipment ({savedTrucksPerLoad} FEU
                      avoided)
                    </span>
                  </div>
                  <div className="step-focus-row">
                    <span className="step-focus-key">Weekly user-rate estimate</span>
                    <span className="step-focus-val mono">
                      ${weeklyDelta.toLocaleString()} / wk (range $
                      {selectedRange[0].toLocaleString()} to ${selectedRange[1].toLocaleString()})
                    </span>
                  </div>
                </div>
              </section>
            </div>
          ) : (
            <div
              id="panel-vehicle-drive"
              role="tabpanel"
              aria-labelledby="tab-vehicle-drive"
              className="erp-panel"
            >
              {vehicleReport && activeFuelState && (
                <>
                  {/* Section 1: Cab & Fuel Selector + Live FHWA 3-Axle Progress Bars */}
                  <section className="proof-section">
                    <div className="proof-section__head">
                      <h3 className="proof-section__title">
                        Class-8 FHWA axle weights ({activeSubmission.name})
                      </h3>
                      <span
                        className={`proof-status ${
                          activeFuelState.axles.passed
                            ? 'proof-status--emerald'
                            : 'proof-status--crimson'
                        }`}
                      >
                        {activeFuelState.axles.passed ? 'FHWA Pass' : 'Overload'}
                      </span>
                    </div>

                    <div className="vd-selector-grid">
                      <div className="vd-seg-track" role="group" aria-label="Tractor cab profile">
                        <button
                          type="button"
                          className="vd-seg-btn"
                          aria-pressed={cabType === 'day_cab'}
                          onClick={() => setCabType('day_cab')}
                        >
                          Day Cab 7,257 kg
                        </button>
                        <button
                          type="button"
                          className="vd-seg-btn"
                          aria-pressed={cabType === 'sleeper_cab'}
                          onClick={() => setCabType('sleeper_cab')}
                        >
                          Sleeper 8,391 kg
                        </button>
                      </div>

                      <div className="vd-seg-track" role="group" aria-label="Diesel fuel state">
                        <button
                          type="button"
                          className="vd-seg-btn"
                          aria-pressed={fuelPct === 100}
                          onClick={() => setFuelPct(100)}
                        >
                          100% Fuel (+643 kg)
                        </button>
                        <button
                          type="button"
                          className="vd-seg-btn"
                          aria-pressed={fuelPct === 10}
                          onClick={() => setFuelPct(10)}
                        >
                          10% Arrival (+64 kg)
                        </button>
                      </div>
                    </div>

                    <p className="erp-note mono">
                      {cabType === 'day_cab'
                        ? `Dry 7,257 kg, 85 kg Driver LHD (-600 mm) + 25 kg gear, Fuel +${activeFuelState.axles.diesel_kg} kg`
                        : `Dry 8,391 kg, 85 kg Driver LHD (-600 mm) + 95 kg bunk/supplies, Fuel +${activeFuelState.axles.diesel_kg} kg`}
                      {activeFuelState.axles.reefer_diesel_kg > 0
                        ? `, Reefer +${activeFuelState.axles.reefer_diesel_kg} kg`
                        : ''}
                    </p>

                    <div className="axle-bar-list">
                      {(
                        [
                          {
                            key: 'steer',
                            label: 'Steer Axle',
                            val: activeFuelState.axles.steer_kg,
                            limit: activeFuelState.axles.limits_kg.steer_kg,
                          },
                          {
                            key: 'drive',
                            label: 'Drive Tandem',
                            val: activeFuelState.axles.drive_tandem_kg,
                            limit: activeFuelState.axles.limits_kg.drive_tandem_kg,
                          },
                          {
                            key: 'trailer',
                            label: 'Trailer Tandem',
                            val: activeFuelState.axles.trailer_tandem_kg,
                            limit: activeFuelState.axles.limits_kg.trailer_tandem_kg,
                          },
                          {
                            key: 'gvw',
                            label: 'Gross Vehicle Weight (GVW)',
                            val: activeFuelState.axles.gvw_kg,
                            limit: activeFuelState.axles.limits_kg.gvw_kg,
                          },
                        ] as const
                      ).map((row) => {
                        const ratio = row.val / row.limit;
                        const over = row.val > row.limit;
                        return (
                          <div key={row.key} className="axle-bar-item">
                            <div className="axle-bar-head">
                              <span className="axle-bar-label">{row.label}</span>
                              <span
                                className={`axle-bar-val mono ${over ? 'axle-bar-val--danger' : ''}`}
                              >
                                {Math.round(row.val).toLocaleString()} /{' '}
                                {row.limit.toLocaleString()} kg ({(ratio * 100).toFixed(1)}%)
                              </span>
                            </div>
                            <div className="load-bar-track" aria-hidden="true">
                              <div
                                className={`load-bar-fill ${
                                  over ? 'load-bar-fill--danger' : 'load-bar-fill--safe'
                                }`}
                                style={{
                                  transform: `scaleX(${Math.max(0.03, Math.min(1, ratio))})`,
                                }}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {standaloneAxleOverload && (
                      <div className="vd-overload-receipt" role="note">
                        <div className="vd-overload-receipt__head">
                          <span className="vd-overload-receipt__title">
                            20t Front-Heavy Axle Overload
                          </span>
                          <span className="proof-status proof-status--crimson mono">
                            Rejected ({standaloneAxleOverload.violationType})
                          </span>
                        </div>
                        <p className="vd-overload-receipt__body mono">
                          Drive tandem{' '}
                          {standaloneAxleOverload.driveTandemKg.toLocaleString('en-US', {
                            minimumFractionDigits: 2,
                            maximumFractionDigits: 2,
                          })}{' '}
                          kg &gt; {standaloneAxleOverload.driveLimitKg.toLocaleString()} kg FHWA
                          limit (Steer {Math.round(standaloneAxleOverload.steerKg).toLocaleString()}{' '}
                          kg, GVW {Math.round(standaloneAxleOverload.gvwKg).toLocaleString()} kg,{' '}
                          {standaloneAxleOverload.verifyMs.toFixed(2)} ms)
                        </p>
                      </div>
                    )}
                  </section>

                  {/* Section 2: Tire (295/75R22.5 @ 110 PSI), Suspension PSD & ISO 1496-1 Floor/Lashing */}
                  <section className="proof-section">
                    <div className="proof-section__head">
                      <h3 className="proof-section__title">
                        Tires ({activeFuelState.tires.size} @ {activeFuelState.tires.cold_psi} PSI)
                        &amp; ASTM D4169 PSD
                      </h3>
                      <span
                        className={`proof-status ${
                          activeFuelState.tires.passed &&
                          vehicleReport.floor.passed &&
                          vehicleReport.lashing.passed
                            ? 'proof-status--emerald'
                            : 'proof-status--crimson'
                        }`}
                      >
                        {activeFuelState.tires.passed ? 'Static Ratings Pass' : 'Tire Overload'}
                      </span>
                    </div>

                    <div
                      className="vd-compare-table"
                      role="table"
                      aria-label="Air-Ride vs Leaf-Spring suspension comparison"
                    >
                      <div className="vd-compare-row vd-compare-row--head" role="row">
                        <span role="columnheader">Metric (ASTM D4169)</span>
                        <span role="columnheader" className="mono">
                          Air-Ride 1.5 Hz
                        </span>
                        <span role="columnheader" className="mono">
                          Leaf-Spring 3.5 Hz
                        </span>
                      </div>
                      <div className="vd-compare-row" role="row">
                        <span role="cell">Sprung Grms</span>
                        <span role="cell" className="mono">
                          {vehicleReport.suspensions.air_ride.grms_sprung.toFixed(3)} g
                        </span>
                        <span role="cell" className="mono">
                          {vehicleReport.suspensions.leaf_spring.grms_sprung.toFixed(3)} g
                        </span>
                      </div>
                      <div className="vd-compare-row" role="row">
                        <span role="cell">Vertical K_dyn</span>
                        <span role="cell" className="mono">
                          {vehicleReport.suspensions.air_ride.k_dyn_vertical.toFixed(2)}×
                        </span>
                        <span role="cell" className="mono">
                          {vehicleReport.suspensions.leaf_spring.k_dyn_vertical.toFixed(2)}×
                        </span>
                      </div>
                      <div className="vd-compare-row" role="row">
                        <span role="cell">Static Deflection</span>
                        <span role="cell" className="mono">
                          {vehicleReport.suspensions.air_ride.static_deflection_mm.toFixed(1)} mm
                        </span>
                        <span role="cell" className="mono">
                          {vehicleReport.suspensions.leaf_spring.static_deflection_mm.toFixed(1)} mm
                        </span>
                      </div>
                      <div className="vd-compare-row" role="row">
                        <span role="cell">0.5g Body Roll</span>
                        <span role="cell" className="mono">
                          {vehicleReport.suspensions.air_ride.roll_angle_deg_05g.toFixed(2)}°
                        </span>
                        <span role="cell" className="mono">
                          {vehicleReport.suspensions.leaf_spring.roll_angle_deg_05g.toFixed(2)}°
                        </span>
                      </div>
                    </div>

                    <div className="step-focus-summary">
                      <div className="step-focus-row">
                        <span className="step-focus-key">
                          295/75R22.5 Load Range {activeFuelState.tires.load_range} (Steer / Drive /
                          Trailer)
                        </span>
                        <span className="step-focus-val mono">
                          {Math.round(activeFuelState.tires.steer.static_kg).toLocaleString()} /{' '}
                          {Math.round(activeFuelState.tires.drive_tandem.static_kg).toLocaleString()}{' '}
                          /{' '}
                          {Math.round(
                            activeFuelState.tires.trailer_tandem.static_kg,
                          ).toLocaleString()}{' '}
                          kg
                        </span>
                      </div>
                      <div className="step-focus-row">
                        <span className="step-focus-key">ISO 1496-1 floor bearing</span>
                        <span className="step-focus-val mono">
                          {Math.round(vehicleReport.floor.peak_kg_m2).toLocaleString()} /{' '}
                          {vehicleReport.floor.limit_kg_m2.toLocaleString()} kg/m² (
                          {(
                            (vehicleReport.floor.peak_kg_m2 / vehicleReport.floor.limit_kg_m2) *
                            100
                          ).toFixed(1)}
                          %, {vehicleReport.floor.critical_box ?? '—'})
                        </span>
                      </div>
                      <div className="step-focus-row">
                        <span className="step-focus-key">
                          ISO 1496-1 lashing ({vehicleReport.lashing.rings} rings)
                        </span>
                        <span className="step-focus-val mono">
                          {vehicleReport.lashing.demand_daN.toLocaleString()} /{' '}
                          {vehicleReport.lashing.total_capacity_daN.toLocaleString()} daN (
                          {vehicleReport.lashing.utilization_pct.toFixed(2)}%)
                        </span>
                      </div>
                    </div>
                  </section>

                  {/* Section 3: Rigid-Body Inertia, SAE J1252 Drag & Honest 50 mph Crosswind Advisory */}
                  <section className="proof-section">
                    <div className="proof-section__head">
                      <h3 className="proof-section__title">
                        Rigid-body inertia &amp; SAE J1252 aero
                      </h3>
                      <span className="proof-status proof-status--emerald mono">
                        {(
                          scenario.cruiseComparison?.avoided_drag_power_kW ??
                          vehicleReport.aerodynamics.P_drag_kW
                        ).toFixed(2)}{' '}
                        kW saved
                      </span>
                    </div>

                    <div className="vd-inertia-grid" aria-label="Cargo rigid-body inertia tensor">
                      <div className="vd-metric-cell">
                        <span className="vd-metric-cell__label">I_xx Roll</span>
                        <span className="vd-metric-cell__val mono">
                          {Math.round(vehicleReport.inertia.I_xx).toLocaleString()} kg·m²
                        </span>
                      </div>
                      <div className="vd-metric-cell">
                        <span className="vd-metric-cell__label">I_yy Pitch</span>
                        <span className="vd-metric-cell__val mono">
                          {Math.round(vehicleReport.inertia.I_yy).toLocaleString()} kg·m²
                        </span>
                      </div>
                      <div className="vd-metric-cell">
                        <span className="vd-metric-cell__label">I_zz Yaw</span>
                        <span className="vd-metric-cell__val mono">
                          {Math.round(vehicleReport.inertia.I_zz).toLocaleString()} kg·m²
                        </span>
                      </div>
                    </div>

                    <div className="step-focus-summary">
                      <div className="step-focus-row">
                        <span className="step-focus-key">
                          SAE J1252 cruise drag ({vehicleReport.aerodynamics.speed_kmh} km/h)
                        </span>
                        <span className="step-focus-val step-focus-val--emerald mono">
                          {vehicleReport.aerodynamics.P_drag_kW.toFixed(2)} kW (
                          {Math.round(vehicleReport.aerodynamics.F_drag_N).toLocaleString()} N)
                          eliminated per avoided truck
                        </span>
                      </div>
                      <div className="step-focus-row">
                        <span className="step-focus-key">Combined CG height / still SRT</span>
                        <span className="step-focus-val mono">
                          h_cg {activeFuelState.crosswind.h_cg_total_m.toFixed(2)} m, still SRT{' '}
                          {activeFuelState.crosswind.SRT_still_g.toFixed(3)} g
                        </span>
                      </div>
                    </div>

                    <div className="vd-advisory" role="note" aria-label="Crosswind rollover advisory">
                      <div className="vd-advisory__head">
                        <span className="vd-advisory__title">
                          50 mph Crosswind Rollover Advisory
                        </span>
                        <span className="proof-status proof-status--amber mono">
                          SRT {activeFuelState.crosswind.SRT_g.toFixed(3)} g (Speed Advisory)
                        </span>
                      </div>
                      <p className="vd-advisory__body">
                        Warning: simultaneous 0.5g curve + 50 mph beam crosswind (
                        {Math.round(activeFuelState.crosswind.M_wind_Nm).toLocaleString()} N·m)
                        lowers modeled SRT to{' '}
                        <strong className="mono">
                          {activeFuelState.crosswind.SRT_g.toFixed(3)} g
                        </strong>{' '}
                        (&lt; 0.50 g; wheel-lift risk). Reduce speed in high winds (screening
                        estimate, not a rollover certification).
                      </p>
                    </div>
                  </section>

                  {/* Section 4: 23 U.S.C. §127 10-Group Federal Bridge Formula B */}
                  <section className="proof-section">
                    <div className="proof-section__head">
                      <h3 className="proof-section__title">
                        Federal Bridge Formula B (23 U.S.C. §127)
                      </h3>
                      <span
                        className={`proof-status mono ${
                          activeFuelState.bridge.passed
                            ? 'proof-status--emerald'
                            : 'proof-status--crimson'
                        }`}
                      >
                        {
                          BRIDGE_GROUP_ORDER.filter((k) => activeFuelState.bridge.groups[k]?.pass)
                            .length
                        }
                        /{BRIDGE_GROUP_ORDER.length} Groups Pass
                      </span>
                    </div>

                    <p className="erp-note">
                      5-axle Class-8 consecutive axle groups at {fuelPct}% fuel (static equal
                      tandem split; inner bridge 2-5 and overall 1-5 checked alongside tandems).
                    </p>

                    <div
                      className="data-table-wrap"
                      tabIndex={0}
                      role="region"
                      aria-label="23 U.S.C. 127 10-group Federal Bridge Formula table"
                    >
                      <table className="compact-table">
                        <thead>
                          <tr>
                            <th scope="col">Group</th>
                            <th scope="col" className="mono">
                              Span (ft)
                            </th>
                            <th scope="col" className="mono">
                              Actual (kg)
                            </th>
                            <th scope="col" className="mono">
                              Limit (kg)
                            </th>
                            <th scope="col">Status</th>
                          </tr>
                        </thead>
                        <tbody>
                          {BRIDGE_GROUP_ORDER.map((gk) => {
                            const g = activeFuelState.bridge.groups[gk];
                            if (!g) return null;
                            const tag = BRIDGE_GROUP_NOTES[gk];
                            return (
                              <tr key={gk}>
                                <th scope="row" className="mono">
                                  {gk}
                                  {tag ? ` (${tag})` : ''}
                                </th>
                                <td className="mono">{g.L_ft.toFixed(2)}</td>
                                <td className="mono">{Math.round(g.actual_kg).toLocaleString()}</td>
                                <td className="mono">
                                  {Math.round(g.bridge_limit_kg).toLocaleString()}
                                </td>
                                <td
                                  className={`mono ${
                                    g.pass
                                      ? 'compact-table__val--emerald'
                                      : 'compact-table__val--crimson'
                                  }`}
                                >
                                  {g.pass ? 'Pass' : 'Over'}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </section>

                  {/* Section 5: Interstate Corridor Mountain Grade Selector */}
                  <section className="proof-section">
                    <div className="proof-section__head">
                      <h3 className="proof-section__title">
                        Corridor grade braking &amp; friction
                      </h3>
                      <span
                        className={`proof-status mono ${
                          activeGrade.valid ? 'proof-status--emerald' : 'proof-status--amber'
                        }`}
                      >
                        {activeGrade.valid
                          ? `${activeGrade.braking_g.toFixed(3)} g Pass`
                          : `${activeGrade.braking_g.toFixed(3)} g Advisory`}
                      </span>
                    </div>

                    <div
                      className="vd-grade-grid"
                      role="group"
                      aria-label="Interstate corridor grade profile"
                    >
                      {GRADE_ORDER.map((gp) => (
                        <button
                          key={gp}
                          type="button"
                          className="vd-grade-btn"
                          aria-pressed={gradeProfile === gp}
                          onClick={() => setGradeProfile(gp)}
                        >
                          {GRADE_LABELS[gp]}
                        </button>
                      ))}
                    </div>

                    <div className="step-focus-summary">
                      <div className="step-focus-row">
                        <span className="step-focus-key">
                          Downhill demand (0.8g + g sin θ) / normal cos θ
                        </span>
                        <span className="step-focus-val mono">
                          {activeGrade.braking_g.toFixed(3)} g / cos θ{' '}
                          {activeGrade.cos_theta.toFixed(4)}
                        </span>
                      </div>
                      <div className="step-focus-row">
                        <span className="step-focus-key">Forward lashing demand (unblocked)</span>
                        <span className="step-focus-val mono">
                          {activeGrade.forward_lashing_daN.toLocaleString()} daN
                          {gradeLashDelta > 0 ? ` (+${gradeLashDelta.toLocaleString()} daN vs Flat)` : ''}
                        </span>
                      </div>
                      {activeGrade.min_friction_margin_g !== null && (
                        <div className="step-focus-row">
                          <span className="step-focus-key">Minimum friction margin</span>
                          <span className="step-focus-val mono">
                            {activeGrade.min_friction_margin_g.toFixed(3)} g
                          </span>
                        </div>
                      )}
                    </div>

                    {!activeGrade.valid && (
                      <div
                        className="vd-advisory"
                        role="note"
                        aria-label="Downhill corridor tipping advisory"
                      >
                        <div className="vd-advisory__head">
                          <span className="vd-advisory__title">
                            Downhill Grade Tipping Advisory ({GRADE_LABELS[gradeProfile]})
                          </span>
                          <span className="proof-status proof-status--amber mono">
                            {activeGrade.violation_type ?? 'road_tipping'}
                          </span>
                        </div>
                        <p className="vd-advisory__body">
                          On {activeGrade.grade_pct.toFixed(1)}% descent, effective forward demand
                          rises to <strong className="mono">{activeGrade.braking_g.toFixed(3)} g</strong>{' '}
                          while deck normal drops to{' '}
                          <strong className="mono">{activeGrade.cos_theta.toFixed(4)}</strong>.
                          Unblocked unit{' '}
                          <strong className="mono">
                            {activeGrade.offending_box_ids.join(', ') || 'unit'}
                          </strong>{' '}
                          requires bulkhead blocking or supplemental top-over restraint before
                          mountain descent (I-80 East 7.5% is an unverified stress case).
                        </p>
                      </div>
                    )}
                  </section>

                  {/* Section 6: EPA SmartWay & GLEC Diesel / CO2 Savings (Editable, Modeled Reference) */}
                  <section className="proof-section">
                    <div className="proof-section__head">
                      <h3 className="proof-section__title">
                        EPA SmartWay &amp; GLEC diesel / CO₂ savings
                      </h3>
                      <span className="proof-status proof-status--muted">Modeled Reference</span>
                    </div>

                    <p className="erp-note">
                      Modeled from EPA 10.180 kg CO₂/US gal (TTW) and illustrative GLEC-style 1.20×
                      WTW reference (12.216 kg/gal). Editable MPG and lane distance; not a
                      carrier-audited Scope 3 certificate.
                    </p>

                    <div className="freight-inputs">
                      <label className="freight-field" htmlFor="carbon-lane-km">
                        <span className="freight-field__label">Lane distance (km)</span>
                        <input
                          id="carbon-lane-km"
                          name="lane_km"
                          type="number"
                          inputMode="decimal"
                          min={1}
                          max={100000}
                          step={50}
                          className="freight-input mono"
                          value={laneKm}
                          onChange={(e) => setLaneKm(Number(e.target.value))}
                        />
                      </label>

                      <label className="freight-field" htmlFor="carbon-mpg">
                        <span className="freight-field__label">Fleet economy (MPG)</span>
                        <input
                          id="carbon-mpg"
                          name="fleet_mpg"
                          type="number"
                          inputMode="decimal"
                          min={1}
                          max={100}
                          step={0.5}
                          className="freight-input mono"
                          value={fleetMpg}
                          onChange={(e) => setFleetMpg(Number(e.target.value))}
                        />
                      </label>
                    </div>

                    {carbonReport && carbonReport.comparison_available ? (
                      <div className="step-focus-summary">
                        <div className="step-focus-row">
                          <span className="step-focus-key">
                            Diesel avoided ({carbonReport.trucks_saved} truck saved)
                          </span>
                          <span className="step-focus-val step-focus-val--emerald mono">
                            {(carbonReport.liters_saved ?? 0).toFixed(1)} L (
                            {(carbonReport.gallons_saved ?? 0).toFixed(1)} US gal)
                          </span>
                        </div>
                        <div className="step-focus-row">
                          <span className="step-focus-key">EPA TTW CO₂ avoided (10.180 kg/gal)</span>
                          <span className="step-focus-val step-focus-val--emerald mono">
                            {(carbonReport.co2_ttw_kg_saved ?? 0).toFixed(1)} kg CO₂
                          </span>
                        </div>
                        <div className="step-focus-row">
                          <span className="step-focus-key">
                            GLEC-style WTW ref (1.20×, 12.216 kg/gal)
                          </span>
                          <span className="step-focus-val mono">
                            {(carbonReport.co2e_wtw_kg_saved ?? 0).toFixed(1)} kg CO₂e
                          </span>
                        </div>
                        <div className="step-focus-row">
                          <span className="step-focus-key">
                            Freight intensity (FFD → Beam + LNS)
                          </span>
                          <span className="step-focus-val mono">
                            {(carbonReport.baseline_intensity_g_co2_per_ton_mile ?? 0).toFixed(1)} →{' '}
                            {carbonReport.intensity_g_co2_per_ton_mile.toFixed(1)} g CO₂/ton-mi
                          </span>
                        </div>
                      </div>
                    ) : (
                      <div className="erp-error" role="alert">
                        Enter positive finite lane distance (km) and fuel economy (MPG).
                      </div>
                    )}
                  </section>

                  {/* Section 7: Law 10 — 49 CFR §177.848 & §177.841(e) Hazmat Segregation */}
                  <section className="proof-section">
                    <div className="proof-section__head">
                      <h3 className="proof-section__title">
                        Law 10: Hazmat segregation (49 CFR §177.848)
                      </h3>
                      <span className="proof-status proof-status--emerald">
                        {scenario.laws10Status?.hazmat_segregation === 'passed'
                          ? 'Active Pass'
                          : 'Guard Armed (No Hazmat)'}
                      </span>
                    </div>

                    <div className="step-focus-summary">
                      <div className="step-focus-row">
                        <span className="step-focus-key">Active manifest status</span>
                        <span className="step-focus-val mono">
                          {scenario.laws10Status?.hazmat_segregation === 'passed'
                            ? 'All hazmat pairs segregated'
                            : 'Non-hazmat manifest (Law 10 active)'}
                        </span>
                      </div>
                      <div className="step-focus-row">
                        <span className="step-focus-key">Policy matrix (conservative project rules)</span>
                        <span className="step-focus-val mono">
                          9 X-prohibited pairs, 600 / 1,000 mm O clearance
                        </span>
                      </div>
                    </div>

                    {standaloneHazmat && (
                      <div className="vd-overload-receipt" role="note">
                        <div className="vd-overload-receipt__head">
                          <span className="vd-overload-receipt__title">
                            Standalone Hazmat Attack (Class {standaloneHazmat.offendingBoxIds.join(' + ')})
                          </span>
                          <span className="proof-status proof-status--crimson mono">
                            Rejected ({standaloneHazmat.violationType})
                          </span>
                        </div>
                        <p className="vd-overload-receipt__body mono">
                          49 CFR §177.848 / §177.841(e) conservative segregation rejected Class{' '}
                          {standaloneHazmat.offendingBoxIds.join(' + ')} drums in{' '}
                          {standaloneHazmat.verifyMsMedian.toFixed(3)} ms median (max{' '}
                          {standaloneHazmat.maxMs.toFixed(3)} ms, n={standaloneHazmat.samplesCount},
                          non-guaranteed worst-case).
                        </p>
                      </div>
                    )}
                  </section>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </dialog>
  );
};
