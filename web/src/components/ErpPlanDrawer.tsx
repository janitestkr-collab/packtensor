import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, RotateCcw, X } from 'lucide-react';
import {
  BlockingDirection,
  LoadingStep,
  MinerId,
  PackingScenario,
  ReferenceFreightRates,
} from '../data/schema';
import {
  ERP_FORMAT_ORDER,
  ERP_SAMPLES,
  ErpFormatId,
  loadingStepsToCsv,
  parseErpPayload,
  triggerFileDownload,
} from '../engine/erp';
import { formatMaterialLabel } from '../engine/verifier';

export type ErpPlanTab = 'plan' | 'erp';

interface ErpPlanDrawerProps {
  open: boolean;
  onClose: () => void;
  scenario: PackingScenario;
  activeMiner: MinerId;
  referenceRates: ReferenceFreightRates;
  loadingStepLimit: number | null;
  onLoadingStepLimitChange: (limit: number | null) => void;
}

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
  loadingStepLimit,
  onLoadingStepLimitChange,
}) => {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const pressedOutsideRef = useRef<boolean>(false);

  const [activeTab, setActiveTab] = useState<ErpPlanTab>('plan');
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
          ) : (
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
          )}
        </div>
      </div>
    </dialog>
  );
};
