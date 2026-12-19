import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  Fuel,
  Play,
  Plus,
  RotateCcw,
  ShieldCheck,
  Truck,
  Trash2,
  X,
} from 'lucide-react';
import {
  BlockingDirection,
  CabType,
  ContainerSpec,
  FuelPct,
  GradeComparisonEntry,
  GradeProfileId,
  HazmatClass,
  LoadingStep,
  MinerId,
  PackingScenario,
  RawBoxSpec,
  ReferenceFreightRates,
  RawManifest,
  StandaloneAxleOverloadReceipt,
  StandaloneHazmatReceipt,
  SuspensionType,
  VehicleDynamicsReport,
} from '../data/schema';
import {
  CONTAINER_PRESET_ORDER,
  CONTAINER_PRESETS,
  ContainerPresetId,
} from '../engine/containerPresets';
import {
  ERP_FORMAT_ORDER,
  CARTON_LIMIT,
  cartonLimitError,
  dispatchQuote,
  reconcileDispatch,
  type DispatchSheet,
  ERP_SAMPLES,
  ErpFormatId,
  loadingStepsToCsv,
  parseErpPayload,
  triggerFileDownload,
} from '../engine/erp';
import {
  normalizeHazmatClass,
  packSandboxManifest,
  SANDBOX_HAZMAT_OPTIONS,
  SandboxPackOutput,
} from '../engine/sandboxPacker';
import {
  BRIDGE_GROUP_ORDER,
  GRADE_ORDER,
  axleWeights,
  carbonSavings,
  computePayloadFuelComparison,
  computeWeightDependentFuelEconomy,
} from '../engine/vehicleDynamics';
import type { DriveManeuverId } from './ContainerArena3D';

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
  cabType: CabType;
  onCabTypeChange: (cab: CabType) => void;
  fuelPct: FuelPct;
  onFuelPctChange: (pct: FuelPct) => void;
  suspensionType: SuspensionType;
  onSuspensionTypeChange: (susp: SuspensionType) => void;
  gradeProfile: GradeProfileId;
  onGradeProfileChange: (grade: GradeProfileId) => void;
  vehicleReport: VehicleDynamicsReport | null;
  gradeProfilesMap: Record<GradeProfileId, GradeComparisonEntry>;
  driveSimActive: boolean;
  driveManeuver?: DriveManeuverId;
  onToggleDriveSim: () => void;
  sandboxActive: boolean;
  onLoadSandbox: (output: SandboxPackOutput) => void;
  onExitSandbox: () => void;
  activeContainer: ContainerSpec;
  activeLoadingSequence?: LoadingStep[];
  activeTotalLashingDaN?: number;
  isHandEdited?: boolean;
  activeContainerPresetId: ContainerPresetId;
  onSelectContainerPreset: (presetId: ContainerPresetId) => void;
}

const GRADE_SHORT_LABELS: Record<GradeProfileId, string> = {
  flat_interstate: 'Flat 0%',
  i80_donner_pass: 'I-80 6%',
  i70_eisenhower: 'I-70 7%',
  i80_donner_pass_east: '7.5%',
};

const GRADE_FULL_LABELS: Record<GradeProfileId, string> = {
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

interface SandboxRow {
  rowId: string;
  sku: string;
  sourceIds?: string[];
  qty: number;
  lengthMm: number;
  widthMm: number;
  heightMm: number;
  kg: number;
  maxLoadKg: number;
  rotations: number;
  stopSeq: number;
  material: string;
  itemClass: string;
  hazmatClass: HazmatClass;
}

function groupBoxesToSandboxRows(boxes: RawBoxSpec[]): SandboxRow[] {
  const rows: SandboxRow[] = [];
  for (const box of boxes) {
    const baseSku = box.id.replace(/-\d{3}$/, '');
    const hz = normalizeHazmatClass(box.hazmat_class);
    const prev = rows[rows.length - 1];
    if (
      prev &&
      prev.sku === baseSku &&
      prev.lengthMm === box.size[0] &&
      prev.widthMm === box.size[1] &&
      prev.heightMm === box.size[2] &&
      prev.kg === box.kg &&
      prev.rotations === box.rotations &&
      prev.itemClass === box.item_class &&
      prev.material === (box.material ?? 'carton_on_plywood') &&
      prev.maxLoadKg === box.max_load_kg &&
      prev.stopSeq === (box.stop_seq ?? 1) &&
      prev.hazmatClass === hz
    ) {
      prev.qty += 1;
      prev.sourceIds?.push(box.id);
    } else {
      rows.push({
        rowId: `row-${rows.length}-${baseSku}`,
        sku: baseSku,
        sourceIds: [box.id],
        qty: 1,
        lengthMm: box.size[0],
        widthMm: box.size[1],
        heightMm: box.size[2],
        kg: box.kg,
        maxLoadKg: box.max_load_kg,
        rotations: box.rotations,
        stopSeq: box.stop_seq ?? 1,
        material: box.material ?? 'carton_on_plywood',
        itemClass: box.item_class,
        hazmatClass: hz,
      });
    }
  }
  return rows;
}

function expandSandboxRowsToBoxes(rows: SandboxRow[]): RawBoxSpec[] {
  if (cartonLimitError(rows)) return [];
  const out: RawBoxSpec[] = [];
  const usedIds = new Set<string>();

  for (const row of rows) {
    const count = row.qty;
    const cleanSku = row.sku.trim() || 'BOX';
    for (let i = 0; i < count; i++) {
      let id = row.sourceIds?.length === count ? row.sourceIds[i]
        : count === 1 ? cleanSku : `${cleanSku}-${String(i + 1).padStart(3, '0')}`;
      let suffix = 2;
      while (usedIds.has(id)) {
        id = `${cleanSku}-${suffix++}`;
      }
      usedIds.add(id);
      out.push({
        id,
        size: [
          Math.max(100, Math.min(12000, Math.round(row.lengthMm))),
          Math.max(100, Math.min(2350, Math.round(row.widthMm))),
          Math.max(100, Math.min(2690, Math.round(row.heightMm))),
        ],
        kg: Math.max(1, Math.min(15000, Math.round(row.kg))),
        max_load_kg: Math.max(0, Math.round(row.maxLoadKg)),
        rotations: row.rotations === 6 ? 6 : 2,
        stop_seq: Math.max(1, Math.round(row.stopSeq)),
        material: row.material || 'carton_on_plywood',
        item_class: row.itemClass || 'pallet',
        hazmat_class: row.hazmatClass,
      });
    }
  }
  return out;
}

function GatewayDispatch({ order }: { order: RawManifest }) {
  const [sheet, setSheet] = useState<DispatchSheet | null>(null);
  const [error, setError] = useState('');
  const [rate, setRate] = useState('');
  const picker = useRef<HTMLInputElement>(null);
  const revision = useRef(0);
  const quote = sheet && dispatchQuote(sheet, Number(rate));
  const download = (name: string, value: unknown) =>
    triggerFileDownload(name, JSON.stringify(value, null, 2), 'application/json');

  async function importFile(file: File) {
    const current = ++revision.current;
    setSheet(null);
    setError('');
    try {
      const text = await file.text();
      if (current === revision.current) setSheet(reconcileDispatch(order, text));
    } catch (err) {
      if (current === revision.current) setError(err instanceof SyntaxError ? 'Invalid dispatch JSON.'
        : err instanceof Error ? err.message : 'Could not read dispatch.');
    }
  }

  return (
    <section className="dispatch-sheet" aria-label="Full-order dispatch">
      <h3><Truck size={19} aria-hidden="true" />Full-order dispatch <span>{order.boxes.length} cartons</span></h3>
      <span>Order <b>{order.name}</b>. Send to <code>POST /v1/pack</code> locally, then import the response.</span>
      <div className="dispatch-actions">
        <button type="button" className="dispatch-button" onClick={() => download('order.json', order)}>Save request</button>
        <button type="button" className="dispatch-button dispatch-import" aria-label="Import Local Gateway Dispatch JSON" onClick={() => picker.current?.click()}>Import dispatch JSON</button>
        <input hidden type="file" ref={picker} accept=".json,application/json" aria-label="Gateway JSON file"
          onChange={e => {
            const file = e.target.files?.[0];
            if (file) void importFile(file);
            e.target.value = '';
          }} />
      </div>
      {error && <div className="erp-error" role="alert">{error}</div>}
      {sheet && (
        <div className="dispatch-result">
          <strong role="status">{order.boxes.length - sheet.unassigned.length}/{order.boxes.length} assigned · {sheet.trucks.length} {sheet.trucks.length === 1 ? 'truck' : 'trucks'}</strong>
          {sheet.unassigned.map(b => <div key={b.box_id} className="erp-error">Unassigned / {b.box_id} ({b.reason})</div>)}
          {sheet.baseline_trucks !== null ? (
            <>
              <label className="dispatch-rate">Agreed rate per truck (USD)
                <input className="freight-input mono" type="number" min="0.01" step="0.01"
                  value={rate} placeholder="Enter rate" onChange={e => setRate(e.target.value)} />
              </label>
              {quote ? (
                <div className="dispatch-quote" role="status">
                  <b>Confirmed freight delta · FFD {sheet.baseline_trucks} → {sheet.trucks.length} trucks</b>
                  <span>${quote.total_usd.toFixed(2)} total at your rate</span>
                  <strong>${Math.abs(quote.savings_vs_ffd_usd).toFixed(2)} {quote.savings_vs_ffd_usd < 0 ? 'extra' : 'saved'}</strong>
                </div>
              ) : <span>Enter a positive USD rate with up to two decimal places for the comparison.</span>}
            </>
          ) : <span>Quote withheld · Complete assignments and a matching gateway FFD comparison are required.</span>}
          <div className="dispatch-actions">
            <button type="button" className="dispatch-button" onClick={() => download('load-sheet.json', { ...sheet, quote })}>
              {quote ? 'Export load sheet & quote' : 'Export load sheet'}
            </button>
          </div>
          <div className="dispatch-fleet">
            {sheet.trucks.map((steps, i) => (
              <details key={i} open>
                <summary>
                  <Truck size={16} aria-hidden="true" />
                  Truck {i + 1}
                  <span>{steps.length} cartons / {steps.at(-1)?.cumulative_kg.toLocaleString()} kg</span>
                  <ChevronRight size={14} aria-hidden="true" />
                </summary>
                <ol aria-label={`Truck ${i + 1} loading sequence`}>
                  {steps.map(s => (
                    <li key={s.box_id}>
                      <div><b>{s.box_id}</b> / Stop {s.stop_seq} / {s.cumulative_kg.toLocaleString()} kg loaded</div>
                      <div>Position {s.pos_mm.join(', ')} mm</div>
                      <div>Size {s.size_mm.join(' × ')} mm</div>
                    </li>
                  ))}
                </ol>
              </details>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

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
  cabType,
  onCabTypeChange,
  fuelPct,
  onFuelPctChange,
  suspensionType,
  onSuspensionTypeChange,
  gradeProfile,
  onGradeProfileChange,
  vehicleReport,
  gradeProfilesMap,
  driveSimActive,
  driveManeuver = 'cruise',
  onToggleDriveSim,
  sandboxActive,
  onLoadSandbox,
  onExitSandbox,
  activeContainer,
  activeLoadingSequence,
  activeTotalLashingDaN,
  isHandEdited = false,
  activeContainerPresetId,
  onSelectContainerPreset,
}) => {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const pressedOutsideRef = useRef<boolean>(false);

  const [activeTab, setActiveTab] = useState<ErpPlanTab>('plan');
  const [hazmatPreviewOpen, setHazmatPreviewOpen] = useState<boolean>(false);
  const [laneKm, setLaneKm] = useState<number>(1000);
  const [fleetMpg, setFleetMpg] = useState<number>(7);
  const [erpFormat, setErpFormat] = useState<ErpFormatId>('edi204');
  const [erpPayload, setErpPayload] = useState<string>(ERP_SAMPLES.edi204.payload);
  const [customRows, setCustomRows] = useState<SandboxRow[] | null>(null);
  const [csvOrderId, setCsvOrderId] = useState('');
  const [erpContainerPreset, setErpContainerPreset] = useState<ContainerPresetId | null>(null);
  const nextCustomSeqRef = useRef<number>(1);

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
  const steps: LoadingStep[] =
    activeLoadingSequence && activeLoadingSequence.length > 0
      ? activeLoadingSequence
      : activeSubmission.loadingSequence;
  const resolvedTotalLashingDaN =
    activeTotalLashingDaN !== undefined ? activeTotalLashingDaN : activeSubmission.totalLashingDaN;
  const totalSteps = steps.length;
  const currentStepCount =
    loadingStepLimit === null ? totalSteps : Math.max(1, Math.min(totalSteps, loadingStepLimit));
  const currentStep: LoadingStep | null =
    totalSteps > 0 ? (steps[currentStepCount - 1] ?? null) : null;

  const activeFuelState = vehicleReport
    ? fuelPct === 100
      ? vehicleReport.fuel_states.departure
      : vehicleReport.fuel_states.arrival
    : null;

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

  const gvwFuelComparison = useMemo(() => {
    const safeMpg = Number.isFinite(fleetMpg) && fleetMpg > 0 ? Math.min(fleetMpg, 100) : null;
    if (safeMpg === null || !activeFuelState) return null;
    const uphillPct = driveSimActive
      ? driveManeuver === 'uphill'
        ? 6.0
        : 0
      : activeGrade.grade_pct;
    const ax = activeFuelState.axles;
    const emptyGvw = ax.tractor_kg + 3040 + ax.container_kg + ax.reefer_diesel_kg;
    const payloadKg = Math.max(0, ax.gvw_kg - emptyGvw);
    return computePayloadFuelComparison({
      payloadKg,
      emptyGvwKg: emptyGvw,
      baselineMpg: safeMpg,
      uphillGradePct: uphillPct,
    });
  }, [fleetMpg, activeFuelState, driveSimActive, driveManeuver, activeGrade.grade_pct]);

  const gvwFuelEconomy = gvwFuelComparison?.loaded ?? null;

  const uphillFuelEconomy = useMemo(() => {
    const safeMpg = Number.isFinite(fleetMpg) && fleetMpg > 0 ? Math.min(fleetMpg, 100) : null;
    if (safeMpg === null || !activeFuelState) return null;
    return computeWeightDependentFuelEconomy(activeFuelState.axles.gvw_kg, safeMpg, 6.0);
  }, [fleetMpg, activeFuelState]);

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
    setCustomRows(null);
    setErpContainerPreset(null);
  };

  const resolvedErpPresetId: ContainerPresetId =
    erpContainerPreset ??
    (erpResult.ok && erpResult.manifest.coldChain ? '40ft_reefer' : '40ft_hc');
  const resolvedErpPreset = CONTAINER_PRESETS[resolvedErpPresetId];

  const baseSandboxRows: SandboxRow[] = useMemo(() => {
    if (!erpResult.ok) return [];
    return groupBoxesToSandboxRows(erpResult.manifest.boxes);
  }, [erpResult]);

  const activeSandboxRows: SandboxRow[] = customRows ?? baseSandboxRows;
  const limitError = cartonLimitError(activeSandboxRows);

  const editedErpBoxes: RawBoxSpec[] = useMemo(
    () => !customRows && erpResult.ok ? erpResult.manifest.boxes : expandSandboxRowsToBoxes(activeSandboxRows),
    [customRows, erpResult, activeSandboxRows],
  );

  const orderId = !erpResult.ok ? '' : erpFormat === 'csv' ? csvOrderId.trim()
    : erpFormat === 'shopify' ? erpResult.manifest.name.slice('Order #'.length) : erpResult.manifest.name;
  const dispatchOrder: RawManifest = {
    name: orderId,
    boxes: editedErpBoxes,
    seed: 'local-order',
    container: [resolvedErpPreset.lengthMm, resolvedErpPreset.widthMm, resolvedErpPreset.heightMm],
    road_securement: true,
    vehicle_profile: 'class8_40ft',
    max_payload_kg: resolvedErpPreset.maxPayloadKg,
    container_tare_kg: resolvedErpPreset.tareKg,
    trailer_rear_mm: resolvedErpPreset.trailerRearMm,
    ...(resolvedErpPreset.reeferMaxLoadHeightMm === null ? {} :
      { reefer_max_load_height_mm: resolvedErpPreset.reeferMaxLoadHeightMm }),
  };

  const editedTotalMassKg = useMemo(
    () => editedErpBoxes.reduce((acc, b) => acc + b.kg, 0),
    [editedErpBoxes],
  );

  const sandboxEmptyGvwKg = useMemo(
    () =>
      axleWeights(
        0,
        resolvedErpPreset.lengthMm * 0.5,
        resolvedErpPreset.lengthMm,
        resolvedErpPreset.reeferMaxLoadHeightMm !== null,
        fuelPct,
        cabType,
        resolvedErpPreset.tareKg,
        resolvedErpPreset.trailerRearMm,
      ).gvw_kg,
    [resolvedErpPreset, fuelPct, cabType],
  );

  const sandboxFuelComparison = useMemo(() => {
    const safeMpg = Number.isFinite(fleetMpg) && fleetMpg > 0 ? Math.min(fleetMpg, 100) : 7;
    return computePayloadFuelComparison({
      payloadKg: editedTotalMassKg,
      emptyGvwKg: sandboxEmptyGvwKg,
      baselineMpg: safeMpg,
      uphillGradePct: 0,
    });
  }, [editedTotalMassKg, sandboxEmptyGvwKg, fleetMpg]);

  const hasBoxOverrides = customRows !== null;

  const updateSandboxRow = (rowId: string, patch: Partial<SandboxRow>) => {
    setCustomRows((prev) => {
      const list = prev ?? baseSandboxRows;
      return list.map((r) => (r.rowId === rowId ? { ...r, ...patch } : r));
    });
  };

  const handleSandboxNumChange = (
    rowId: string,
    field: 'lengthMm' | 'widthMm' | 'heightMm' | 'kg' | 'qty',
    rawVal: string,
    minVal: number,
    maxVal: number,
  ) => {
    const parsed = field === 'qty' ? Number(rawVal) : Number.parseInt(rawVal, 10);
    if (!Number.isFinite(parsed)) return;
    if (field === 'qty' && !Number.isSafeInteger(parsed)) return;
    updateSandboxRow(rowId, { [field]: Math.max(minVal, Math.min(maxVal, parsed)) });
  };

  const handleSandboxHazmatChange = (rowId: string, nextClass: HazmatClass) => {
    updateSandboxRow(rowId, { hazmatClass: nextClass });
  };

  const handleAddCustomBox = () => {
    const seq = nextCustomSeqRef.current++;
    const newRow: SandboxRow = {
      rowId: `custom-${seq}-${Date.now()}`,
      sku: `CUSTOM-${seq}`,
      qty: 1,
      lengthMm: 1200,
      widthMm: 1000,
      heightMm: 1000,
      kg: 320,
      maxLoadKg: 500,
      rotations: 2,
      stopSeq: 1,
      material: 'wood_on_wood',
      itemClass: 'pallet',
      hazmatClass: 'NONE',
    };
    setCustomRows((prev) => [...(prev ?? baseSandboxRows), newRow]);
  };

  const handleRemoveSandboxRow = (rowId: string) => {
    setCustomRows((prev) => {
      const list = prev ?? baseSandboxRows;
      if (list.length <= 1) return list;
      return list.filter((r) => r.rowId !== rowId);
    });
  };

  const handleInjectHazmatConflict = () => {
    setCustomRows((prev) => {
      const list = [...(prev ?? baseSandboxRows)];
      if (list.length === 0) return list;
      if (list.length === 1) {
        const seq = nextCustomSeqRef.current++;
        return [
          { ...list[0], hazmatClass: '3' },
          {
            rowId: `custom-hz-${seq}`,
            sku: `OXIDIZER-${seq}`,
            qty: 1,
            lengthMm: 1200,
            widthMm: 1000,
            heightMm: 1000,
            kg: 280,
            maxLoadKg: 400,
            rotations: 2,
            stopSeq: 1,
            material: 'wood_on_wood',
            itemClass: 'pallet',
            hazmatClass: '5.1',
          },
        ];
      }
      return list.map((r, idx) =>
        idx === 0
          ? { ...r, hazmatClass: '3' }
          : idx === 1
            ? { ...r, hazmatClass: '5.1' }
            : r,
      );
    });
  };

  const handlePackAndVerifyIn3D = () => {
    if (!erpResult.ok || limitError || editedErpBoxes.length === 0) return;
    const packed = packSandboxManifest(
      erpResult.manifest,
      editedErpBoxes,
      erpContainerPreset ?? undefined,
    );
    onLoadSandbox(packed);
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
    const tag = isHandEdited ? 'hand-edited' : sandboxActive ? 'sandbox' : effectiveMinerId;
    triggerFileDownload(
      `packtensor-${scenario.id}-${tag}-loading-plan.csv`,
      csv,
      'text/csv;charset=utf-8',
    );
  };

  const handleExportJson = () => {
    if (steps.length === 0) return;
    const tag = isHandEdited ? 'hand-edited' : sandboxActive ? 'sandbox' : effectiveMinerId;
    const payload = JSON.stringify(
      {
        scenario: scenario.id,
        hand_edited: isHandEdited,
        container_preset: activeContainerPresetId,
        container_mm: [
          activeContainer.lengthMm,
          activeContainer.widthMm,
          activeContainer.heightMm,
        ],
        solver: isHandEdited
          ? 'Hand-Edited 3D Layout'
          : sandboxActive
            ? 'Live Cargo Sandbox'
            : activeSubmission.name,
        total_steps: steps.length,
        total_lashing_daN: resolvedTotalLashingDaN,
        loading_sequence: steps,
      },
      null,
      2,
    );
    triggerFileDownload(
      `packtensor-${scenario.id}-${tag}-loading-plan.json`,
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
              {activeTab === 'vehicle' ? 'Vehicle & Physics' : 'ERP & Loading Plan'}
            </h2>
            {activeTab === 'vehicle' ? (
              <span className="proof-status proof-status--muted">
                {driveSimActive || gradeProfile !== 'flat_interstate'
                  ? 'Live Simulation'
                  : scenario.shortLabel}
              </span>
            ) : (
              <span className="proof-sheet__scenario">{scenario.shortLabel}</span>
            )}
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
              Vehicle &amp; Physics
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
                    Topological forklift order (
                    {isHandEdited
                      ? 'Hand-Edited 3D'
                      : sandboxActive
                        ? 'Live Sandbox'
                        : activeSubmission.name}
                    )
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
                    Total lashing {resolvedTotalLashingDaN.toLocaleString()} daN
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
                    {erpResult.ok ? limitError ? 'Over limit' : `${editedErpBoxes.length} cartons` : 'Schema error'}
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

                <details className="erp-raw-details">
                  <summary className="erp-raw-summary">Raw EDI 204 / JSON / CSV Paste</summary>
                  <div className="erp-raw-details__body">
                    <p className="erp-note">
                      Source sample:{' '}
                      <code className="mono">{ERP_SAMPLES[erpFormat].sourceFile}</code> (strict
                      parser matching <code className="mono">erp.py</code>, zero dimension
                      guessing).
                    </p>

                    <label className="sr-only" htmlFor="erp-payload-editor">
                      ERP payload text
                    </label>
                    <textarea
                      id="erp-payload-editor"
                      className="erp-textarea mono"
                      rows={5}
                      spellCheck={false}
                      value={erpPayload}
                      onChange={(e) => {
                        setErpPayload(e.target.value);
                        setCsvOrderId('');
                        setCustomRows(null);
                      }}
                    />
                  </div>
                </details>

                {erpResult.ok ? (
                  <div className="erp-preview">
                    <div className="container-size-bar">
                      <span className="container-size-bar__label">Container size</span>
                      <div
                        className="container-size-seg"
                        role="group"
                        aria-label="ISO and US container size selector"
                      >
                        {CONTAINER_PRESET_ORDER.map((pid) => {
                          const p = CONTAINER_PRESETS[pid];
                          const isSelected = resolvedErpPresetId === pid;
                          return (
                            <button
                              key={pid}
                              type="button"
                              className="container-size-btn"
                              aria-pressed={isSelected}
                              title={`${p.name}: ${p.lengthMm.toLocaleString()} × ${p.widthMm.toLocaleString()} × ${p.heightMm.toLocaleString()} mm, payload ${p.maxPayloadKg.toLocaleString()} kg, tare ${p.tareKg.toLocaleString()} kg`}
                              onClick={() => {
                                setErpContainerPreset(pid);
                                onSelectContainerPreset(pid);
                              }}
                            >
                              {p.shortLabel}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="step-focus-row">
                      <span className="step-focus-key">Shipment &amp; equipment</span>
                      <span className="step-focus-val mono">
                        {erpResult.manifest.name} ({resolvedErpPreset.name})
                      </span>
                    </div>
                    <div className="step-focus-row">
                      <span className="step-focus-key">Container envelope</span>
                      <span className="step-focus-val mono">
                        {resolvedErpPreset.lengthMm.toLocaleString()}×
                        {resolvedErpPreset.widthMm.toLocaleString()}×
                        {resolvedErpPreset.heightMm.toLocaleString()} mm (
                        {resolvedErpPreset.maxPayloadKg.toLocaleString()} kg max,{' '}
                        {resolvedErpPreset.tareKg.toLocaleString()} kg tare)
                        {resolvedErpPreset.reeferMaxLoadHeightMm
                          ? ` [Red line ${resolvedErpPreset.reeferMaxLoadHeightMm} mm]`
                          : ''}
                      </span>
                    </div>
                    {!limitError && <>
                    <div className="step-focus-row">
                      <span className="step-focus-key">Sandbox manifest totals</span>
                      <span className="step-focus-val mono">
                        {editedErpBoxes.length} units,{' '}
                        {editedTotalMassKg.toLocaleString()} kg,{' '}
                        {new Set(editedErpBoxes.map((b) => b.stop_seq ?? 1)).size} stops
                      </span>
                    </div>

                    <div
                      className="sandbox-fuel-bar"
                      role="status"
                      aria-live="polite"
                      aria-label="Live sandbox fuel economy"
                    >
                      <div className="sandbox-fuel-bar__head">
                        <span className="sandbox-fuel-bar__title">
                          <Fuel size={12} aria-hidden="true" />
                          <span>Live Fuel Economy</span>
                        </span>
                        <span className="sandbox-fuel-bar__gvw mono">
                          {Math.round(sandboxFuelComparison.loaded_gvw_kg).toLocaleString()} kg GVW
                        </span>
                      </div>
                      <div className="sandbox-fuel-bar__metrics mono">
                        <strong className="sandbox-fuel-bar__kml">
                          {sandboxFuelComparison.loaded.km_per_liter.toFixed(2)} km/L
                        </strong>
                        <span>{sandboxFuelComparison.loaded.effective_mpg.toFixed(2)} MPG</span>
                        <span>
                          {sandboxFuelComparison.loaded.liters_per_100km.toFixed(1)} L/100km
                        </span>
                      </div>
                      <div className="sandbox-fuel-bar__delta mono">
                        <span>
                          Empty {sandboxFuelComparison.empty.km_per_liter.toFixed(2)} →{' '}
                          {sandboxFuelComparison.loaded.km_per_liter.toFixed(2)} km/L (
                          {sandboxFuelComparison.penalty_pct.toFixed(1)}%)
                        </span>
                        <span className="sandbox-fuel-bar__penalty">
                          +{Math.round(sandboxFuelComparison.extra_liters_per_1000km)} L/1000km
                        </span>
                      </div>
                    </div>

                    </>}
                    <div className="sandbox-editor-head">
                      <span className="sandbox-editor-title">Quick Box &amp; Hazmat Editor</span>
                      <div className="sandbox-editor-actions">
                        <button
                          type="button"
                          className="sandbox-ghost-btn sandbox-add-btn"
                          disabled={!!limitError || editedErpBoxes.length >= CARTON_LIMIT}
                          onClick={handleAddCustomBox}
                        >
                          <Plus size={11} aria-hidden="true" />
                          <span>Add Box</span>
                        </button>
                        <button
                          type="button"
                          className="sandbox-ghost-btn sandbox-hazmat-test-btn"
                          disabled={activeSandboxRows.length === 0}
                          onClick={handleInjectHazmatConflict}
                        >
                          Class 3 + 5.1
                        </button>
                        {hasBoxOverrides && (
                          <button
                            type="button"
                            className="sandbox-ghost-btn"
                            onClick={() => setCustomRows(null)}
                          >
                            Reset
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="erp-parsed-list" role="list" aria-label="Custom cargo sandbox rows">
                      {activeSandboxRows.map((row) => (
                        <div
                          key={row.rowId}
                          className="erp-parsed-row sandbox-row mono"
                          role="listitem"
                        >
                          <div className="sandbox-row__top">
                            <span className="erp-parsed-row__id">{row.sku}</span>
                            <span className="erp-parsed-row__stop">S{row.stopSeq}</span>
                            <label className="sandbox-hazmat-wrap">
                              <span className="sr-only">Hazmat class for {row.sku}</span>
                              <select
                                className={`sandbox-hazmat-select mono ${
                                  row.hazmatClass !== 'NONE' && row.hazmatClass !== 'FOOD_PHARMA'
                                    ? 'sandbox-hazmat-select--alert'
                                    : ''
                                }`}
                                value={row.hazmatClass}
                                onChange={(e) =>
                                  handleSandboxHazmatChange(
                                    row.rowId,
                                    e.target.value as HazmatClass,
                                  )
                                }
                              >
                                {SANDBOX_HAZMAT_OPTIONS.map((opt) => (
                                  <option key={opt.value} value={opt.value}>
                                    {opt.label}
                                  </option>
                                ))}
                              </select>
                            </label>
                            <button
                              type="button"
                              className="sandbox-remove-btn"
                              aria-label={`Remove ${row.sku}`}
                              disabled={activeSandboxRows.length <= 1}
                              onClick={() => handleRemoveSandboxRow(row.rowId)}
                            >
                              <Trash2 size={12} aria-hidden="true" />
                            </button>
                          </div>

                          <div className="sandbox-row__dims">
                            <label className="sandbox-dim-field">
                              <span className="sandbox-dim-tag">L</span>
                              <input
                                type="number"
                                className="sandbox-dim-input mono"
                                aria-label={`Length mm for ${row.sku}`}
                                min={100}
                                max={12000}
                                step={50}
                                value={row.lengthMm}
                                onChange={(e) =>
                                  handleSandboxNumChange(row.rowId, 'lengthMm', e.target.value, 100, 12000)
                                }
                              />
                            </label>
                            <span className="sandbox-dim-x" aria-hidden="true">×</span>
                            <label className="sandbox-dim-field">
                              <span className="sandbox-dim-tag">W</span>
                              <input
                                type="number"
                                className="sandbox-dim-input mono"
                                aria-label={`Width mm for ${row.sku}`}
                                min={100}
                                max={2350}
                                step={50}
                                value={row.widthMm}
                                onChange={(e) =>
                                  handleSandboxNumChange(row.rowId, 'widthMm', e.target.value, 100, 2350)
                                }
                              />
                            </label>
                            <span className="sandbox-dim-x" aria-hidden="true">×</span>
                            <label className="sandbox-dim-field">
                              <span className="sandbox-dim-tag">H</span>
                              <input
                                type="number"
                                className="sandbox-dim-input mono"
                                aria-label={`Height mm for ${row.sku}`}
                                min={100}
                                max={2690}
                                step={50}
                                value={row.heightMm}
                                onChange={(e) =>
                                  handleSandboxNumChange(row.rowId, 'heightMm', e.target.value, 100, 2690)
                                }
                              />
                            </label>
                            <label className="sandbox-dim-field sandbox-dim-field--kg">
                              <input
                                type="number"
                                className="sandbox-kg-input mono"
                                aria-label={`Weight kg for ${row.sku}`}
                                min={1}
                                max={15000}
                                step={10}
                                value={row.kg}
                                onChange={(e) =>
                                  handleSandboxNumChange(row.rowId, 'kg', e.target.value, 1, 15000)
                                }
                              />
                              <span className="sandbox-kg-unit">kg</span>
                            </label>
                            <label className="sandbox-dim-field sandbox-dim-field--qty">
                              <span className="sandbox-dim-tag">×</span>
                              <input
                                type="number"
                                className="sandbox-qty-input mono"
                                aria-label={`Quantity for ${row.sku}`}
                                min={1}
                                max={CARTON_LIMIT}
                                step={1}
                                value={row.qty}
                                onChange={(e) =>
                                  handleSandboxNumChange(row.rowId, 'qty', e.target.value, 1, Number.MAX_SAFE_INTEGER)
                                }
                              />
                            </label>
                          </div>
                        </div>
                      ))}
                    </div>

                    {limitError && <div className="erp-error dispatch-alert" role="alert"><AlertTriangle size={18} aria-hidden="true" />{limitError}</div>}
                    <div className="sandbox-cta-row">
                      <button
                        type="button"
                        className="sandbox-pack-btn"
                        aria-label="Pack and verify the first truck in 3D"
                        disabled={!!limitError || !editedErpBoxes.length}
                        onClick={handlePackAndVerifyIn3D}
                      >
                        <Play size={13} aria-hidden="true" />
                        <span>Pack first truck in 3D</span>
                      </button>
                      {sandboxActive && (
                        <button
                          type="button"
                          className="sandbox-exit-btn"
                          onClick={onExitSandbox}
                        >
                          <RotateCcw size={12} aria-hidden="true" />
                          <span>Return to Verified Epoch</span>
                        </button>
                      )}
                    </div>
                    {erpFormat === 'csv' && (
                      <label className="freight-field">WMS order ID for dispatch
                        <input className="freight-input" value={csvOrderId} placeholder="Required for gateway request"
                          onChange={e => setCsvOrderId(e.target.value)} />
                      </label>
                    )}
                    {orderId && editedErpBoxes.length > 0 && (
                      <GatewayDispatch key={JSON.stringify(dispatchOrder)} order={dispatchOrder} />
                    )}
                  </div>
                ) : (
                  <div className="erp-error dispatch-alert" role="alert">
                    <AlertTriangle size={18} aria-hidden="true" />{erpResult.error}
                  </div>
                )}
              </section>

              <details className="proof-section pilot-options">
                <summary>Illustrative freight rates · Separate sample scenario</summary>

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
              </details>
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
                  {/* ABOVE THE FOLD 1: Class-8 5-Axle Rig SVG + 3 Horizontal Axle Load Bars */}
                  <section className="proof-section">
                    <div className="vd-visual-head">
                      <h3 className="proof-section__title">Class-8 configuration</h3>
                      <div className="vd-compact-controls">
                        <div className="vd-mini-seg" role="group" aria-label="Tractor cab profile">
                          <button
                            type="button"
                            className="vd-mini-seg__btn"
                            aria-pressed={cabType === 'day_cab'}
                            onClick={() => onCabTypeChange('day_cab')}
                          >
                            Day
                          </button>
                          <button
                            type="button"
                            className="vd-mini-seg__btn"
                            aria-pressed={cabType === 'sleeper_cab'}
                            onClick={() => onCabTypeChange('sleeper_cab')}
                          >
                            Sleeper
                          </button>
                        </div>

                        <div className="vd-mini-seg" role="group" aria-label="Diesel fuel state">
                          <button
                            type="button"
                            className="vd-mini-seg__btn mono"
                            aria-pressed={fuelPct === 100}
                            onClick={() => onFuelPctChange(100)}
                          >
                            Fuel 100%
                          </button>
                          <button
                            type="button"
                            className="vd-mini-seg__btn mono"
                            aria-pressed={fuelPct === 10}
                            onClick={() => onFuelPctChange(10)}
                          >
                            10%
                          </button>
                        </div>
                      </div>
                    </div>

                    {/* Crisp Inline SVG 5-Axle Class-8 Rig Silhouette (Day vs Sleeper + Live Fuel Bar) */}
                    <div className="rig-svg-wrap">
                      <svg
                        viewBox="0 0 420 108"
                        className="rig-svg"
                        role="img"
                        aria-label={`5-axle Class-8 ${cabType === 'sleeper_cab' ? 'Sleeper Cab' : 'Day Cab'} rig at ${fuelPct}% diesel fuel, GVW ${Math.round(activeFuelState.axles.gvw_kg).toLocaleString()} kg`}
                      >
                        {/* Ground datum line */}
                        <line x1="12" y1="98" x2="408" y2="98" className="rig-svg__ground" />

                        {/* 40ft ISO Container Body & Corrugation */}
                        <rect x="150" y="16" width="248" height="58" rx="3" className="rig-svg__trailer" />
                        {[168, 186, 204, 222, 240, 258, 276, 294, 312, 330, 348, 366, 384].map((rx) => (
                          <line key={rx} x1={rx} y1="20" x2={rx} y2="70" className="rig-svg__rib" />
                        ))}
                        {/* Trailer Chassis Beam & Landing Gear */}
                        <rect x="148" y="74" width="250" height="5" rx="1.5" className="rig-svg__chassis" />
                        <path d="M214 79 L214 91 M210 91 L218 91" className="rig-svg__stroke" />

                        {/* Tractor Chassis Rail & Fifth-Wheel Coupler */}
                        <rect x="26" y="77" width="144" height="5" rx="1.5" className="rig-svg__chassis" />
                        <rect x="148" y="73" width="16" height="4" rx="1" className="rig-svg__chassis" />

                        {/* Tractor Hood & Cab Silhouette: switches cleanly between Day Cab & Sleeper Cab */}
                        {cabType === 'sleeper_cab' ? (
                          <g>
                            {/* Raised Aero Sleeper Fairing + Extended Berth */}
                            <path
                              d="M28 76 L28 60 Q30 51 44 49 L62 47 L69 27 Q76 18 102 18 L138 18 L138 76 Z"
                              className="rig-svg__cab"
                            />
                            {/* Windshield & Side Door Window */}
                            <path d="M68 47 L74 32 L92 32 L92 47 Z" className="rig-svg__glass" />
                            {/* Sleeper Berth Upper Window */}
                            <rect x="108" y="34" width="18" height="10" rx="2" className="rig-svg__glass" />
                            <line x1="98" y1="20" x2="98" y2="75" className="rig-svg__rib" />
                          </g>
                        ) : (
                          <g>
                            {/* Compact Day Cab Profile (flat vertical rear cab wall) */}
                            <path
                              d="M28 76 L28 60 Q30 51 44 49 L62 47 L69 29 Q72 25 82 25 L108 25 L108 76 Z"
                              className="rig-svg__cab"
                            />
                            {/* Windshield & Side Door Window */}
                            <path d="M68 47 L74 32 L96 32 L96 47 Z" className="rig-svg__glass" />
                          </g>
                        )}

                        {/* Live Diesel Fuel Tank & Dynamic Fill Bar (100% vs 10%) */}
                        <rect x="72" y="68" width="42" height="9" rx="2" className="rig-svg__tank-track" />
                        <rect
                          x="73.5"
                          y="69.5"
                          width={fuelPct === 100 ? 39 : 6}
                          height="6"
                          rx="1.2"
                          className={fuelPct === 100 ? 'rig-svg__tank-fill--full' : 'rig-svg__tank-fill--low'}
                        />

                        {/* 5-Axle Wheel Sets: Steer (1), Drive Tandem (2-3), Trailer Tandem (4-5) */}
                        {[
                          { cx: 50, group: 'steer' },
                          { cx: 146, group: 'drive' },
                          { cx: 170, group: 'drive' },
                          { cx: 342, group: 'trailer' },
                          { cx: 366, group: 'trailer' },
                        ].map((w) => (
                          <g key={w.cx}>
                            <circle cx={w.cx} cy="87" r="10.5" className="rig-svg__tire" />
                            <circle cx={w.cx} cy="87" r="5" className="rig-svg__rim" />
                            <circle cx={w.cx} cy="87" r="1.8" className="rig-svg__hub" />
                          </g>
                        ))}
                      </svg>
                    </div>

                    {/* 3 Clean Horizontal Axle Load Bars Directly Underneath Steer / Drive / Trailer */}
                    <div className="axle-trio-grid" aria-label="FHWA 3-group axle weights">
                      {(
                        [
                          {
                            key: 'steer',
                            label: 'Steer',
                            val: activeFuelState.axles.steer_kg,
                            limit: activeFuelState.axles.limits_kg.steer_kg,
                          },
                          {
                            key: 'drive',
                            label: 'Drive',
                            val: activeFuelState.axles.drive_tandem_kg,
                            limit: activeFuelState.axles.limits_kg.drive_tandem_kg,
                          },
                          {
                            key: 'trailer',
                            label: 'Trailer',
                            val: activeFuelState.axles.trailer_tandem_kg,
                            limit: activeFuelState.axles.limits_kg.trailer_tandem_kg,
                          },
                        ] as const
                      ).map((row) => {
                        const ratio = row.val / row.limit;
                        const over = row.val > row.limit;
                        return (
                          <div
                            key={row.key}
                            className="axle-trio-item"
                            title={`${row.label}: ${Math.round(row.val).toLocaleString()} / ${row.limit.toLocaleString()} kg (${(ratio * 100).toFixed(1)}%)`}
                          >
                            <div className="axle-trio-item__head">
                              <span className="axle-trio-item__label">{row.label}</span>
                              <span className="axle-trio-item__pct mono">
                                {(ratio * 100).toFixed(0)}%
                              </span>
                            </div>
                            <div className="axle-trio-track" aria-hidden="true">
                              <div
                                className={`axle-trio-fill ${
                                  over ? 'axle-trio-fill--danger' : 'axle-trio-fill--pass'
                                }`}
                                style={{
                                  transform: `scaleX(${Math.max(0.04, Math.min(1, ratio))})`,
                                }}
                              />
                            </div>
                            <span
                              className={`axle-trio-item__val mono ${
                                over ? 'axle-bar-val--danger' : ''
                              }`}
                            >
                              {Math.round(row.val).toLocaleString()} kg
                            </span>
                          </div>
                        );
                      })}
                    </div>

                    <div className="vd-gvw-strip">
                      <span className="vd-gvw-strip__metric mono">
                        GVW {Math.round(activeFuelState.axles.gvw_kg).toLocaleString()} /{' '}
                        {activeFuelState.axles.limits_kg.gvw_kg.toLocaleString()} kg (
                        {(
                          (activeFuelState.axles.gvw_kg /
                            activeFuelState.axles.limits_kg.gvw_kg) *
                          100
                        ).toFixed(1)}
                        %)
                      </span>
                      <span
                        className={`proof-status ${
                          activeFuelState.axles.passed && activeFuelState.bridge.passed
                            ? 'proof-status--emerald'
                            : 'proof-status--crimson'
                        }`}
                      >
                        {activeFuelState.axles.passed && activeFuelState.bridge.passed
                          ? 'FHWA + Bridge Pass'
                          : 'Overload'}
                      </span>
                    </div>
                  </section>

                  {/* ABOVE THE FOLD 2: Road Grade & Slope Segmented Pill + Slope Triangle + Chip */}
                  <section className="proof-section">
                    <div className="proof-section__head">
                      <h3 className="proof-section__title">Road grade &amp; slope</h3>
                      <button
                        type="button"
                        className={`vd-sim-link ${driveSimActive ? 'vd-sim-link--active' : ''}`}
                        aria-pressed={driveSimActive}
                        onClick={onToggleDriveSim}
                      >
                        <Play size={11} aria-hidden="true" />
                        <span>{driveSimActive ? '3D Sim Active' : 'Simulate 3D'}</span>
                      </button>
                    </div>

                    <div
                      className="vd-grade-seg"
                      role="group"
                      aria-label="Interstate corridor grade profile"
                    >
                      {GRADE_ORDER.map((gp) => (
                        <button
                          key={gp}
                          type="button"
                          className="vd-grade-seg__btn"
                          aria-pressed={gradeProfile === gp}
                          onClick={() => onGradeProfileChange(gp)}
                        >
                          {GRADE_SHORT_LABELS[gp]}
                        </button>
                      ))}
                    </div>

                    <div className="vd-grade-telemetry">
                      <div className="vd-grade-g">
                        <svg
                          viewBox="0 0 32 18"
                          className="slope-tri-svg"
                          aria-hidden="true"
                        >
                          <line x1="2" y1="15" x2="30" y2="15" className="slope-tri-svg__base" />
                          <line
                            x1="2"
                            y1={15 - Math.round((activeGrade.grade_pct / 7.5) * 11)}
                            x2="30"
                            y2="15"
                            className="slope-tri-svg__ramp"
                          />
                        </svg>
                        <span className="vd-grade-g__val mono">
                          {activeGrade.braking_g.toFixed(2)}g
                        </span>
                      </div>

                      {!activeGrade.valid ? (
                        <span className="vd-grade-chip vd-grade-chip--amber" role="status">
                          <AlertTriangle size={12} aria-hidden="true" />
                          <span>
                            {activeGrade.grade_pct % 1 === 0
                              ? activeGrade.grade_pct.toFixed(0)
                              : activeGrade.grade_pct.toFixed(1)}
                            % Grade: {activeGrade.offending_box_ids.join(', ') || 'Unit'} Restraint
                            Advisory
                          </span>
                        </span>
                      ) : (
                        <span className="vd-grade-chip vd-grade-chip--emerald" role="status">
                          <Check size={12} aria-hidden="true" />
                          <span>0% Flat: All Units Secured</span>
                        </span>
                      )}
                    </div>
                  </section>

                  {/* ABOVE THE FOLD 3: Environmental Impact Apple-Health Comparison Bars + Inline Inputs */}
                  <section className="proof-section">
                    <div className="proof-section__head">
                      <h3 className="proof-section__title">Environmental impact</h3>
                      <span className="proof-status proof-status--muted">Modeled Reference</span>
                    </div>

                    {carbonReport && carbonReport.comparison_available ? (
                      <div className="co2-compare" aria-label="EPA CO2 freight intensity comparison">
                        {(() => {
                          const baseG = carbonReport.baseline_intensity_g_co2_per_ton_mile ?? 162;
                          const winG = carbonReport.intensity_g_co2_per_ton_mile;
                          const winRatio = baseG > 0 ? Math.max(0.08, Math.min(1, winG / baseG)) : 0.5;
                          const pctDrop = baseG > 0 ? Math.round((1 - winG / baseG) * 100) : 50;
                          return (
                            <>
                              <div className="co2-bar-row">
                                <span className="co2-bar-row__label">
                                  {carbonReport.baseline_trucks} Trucks
                                </span>
                                <div className="co2-bar-track" aria-hidden="true">
                                  <div
                                    className="co2-bar-fill co2-bar-fill--slate"
                                    style={{ transform: 'scaleX(1)' }}
                                  />
                                </div>
                                <span className="co2-bar-row__val mono">
                                  {Math.round(baseG)} g
                                </span>
                              </div>

                              <div className="co2-bar-row">
                                <span className="co2-bar-row__label">
                                  {carbonReport.trucks} Truck
                                </span>
                                <div className="co2-bar-track" aria-hidden="true">
                                  <div
                                    className="co2-bar-fill co2-bar-fill--emerald"
                                    style={{ transform: `scaleX(${winRatio})` }}
                                  />
                                </div>
                                <span className="co2-bar-row__val co2-bar-row__val--emerald mono">
                                  {Math.round(winG)} g
                                </span>
                              </div>

                              <div className="co2-delta-row mono">
                                <span className="co2-delta-row__pct">-{pctDrop}% intensity</span>
                                <span className="co2-delta-row__kg">
                                  {(carbonReport.co2_ttw_kg_saved ?? 0).toFixed(1)} kg CO₂ saved
                                </span>
                              </div>
                            </>
                          );
                        })()}
                      </div>
                    ) : (
                      <div className="erp-error" role="alert">
                        Enter positive finite lane distance (km) and fuel economy (MPG).
                      </div>
                    )}

                    <div className="co2-inline-inputs">
                      <label className="co2-mini-field" htmlFor="carbon-lane-km">
                        <span className="co2-mini-field__label">Lane</span>
                        <input
                          id="carbon-lane-km"
                          name="lane_km"
                          type="number"
                          inputMode="decimal"
                          min={1}
                          max={100000}
                          step={50}
                          className="co2-mini-input mono"
                          value={laneKm}
                          onChange={(e) => setLaneKm(Number(e.target.value))}
                        />
                        <span className="co2-mini-field__unit mono">km</span>
                      </label>

                      <label className="co2-mini-field" htmlFor="carbon-mpg">
                        <span className="co2-mini-field__label">Fleet</span>
                        <input
                          id="carbon-mpg"
                          name="fleet_mpg"
                          type="number"
                          inputMode="decimal"
                          min={1}
                          max={100}
                          step={0.5}
                          className="co2-mini-input mono"
                          value={fleetMpg}
                          onChange={(e) => setFleetMpg(Number(e.target.value))}
                        />
                        <span className="co2-mini-field__unit mono">MPG</span>
                      </label>
                    </div>

                    {gvwFuelEconomy && gvwFuelComparison && (
                      <div className="co2-gvw-card" aria-label="GVW-adjusted effective fuel economy">
                        <div className="co2-gvw-card__head">
                          <span className="co2-gvw-card__title">GVW-Adjusted Fuel Economy</span>
                          <span className="co2-gvw-card__metric mono">
                            <strong>{gvwFuelEconomy.km_per_liter.toFixed(2)} km/L</strong>
                            <span>{gvwFuelEconomy.effective_mpg.toFixed(2)} MPG</span>
                            <span>{gvwFuelEconomy.liters_per_100km.toFixed(1)} L/100km</span>
                          </span>
                        </div>
                        <div className="co2-gvw-card__meta mono">
                          <span>
                            Empty {gvwFuelComparison.empty.km_per_liter.toFixed(2)} →{' '}
                            {gvwFuelEconomy.km_per_liter.toFixed(2)} km/L (
                            {gvwFuelComparison.penalty_pct.toFixed(1)}%, +
                            {Math.round(gvwFuelComparison.extra_liters_per_1000km)} L/1000km)
                          </span>
                          {uphillFuelEconomy && gvwFuelEconomy.uphill_grade_pct === 0 && (
                            <span>
                              +6% climb: {uphillFuelEconomy.km_per_liter.toFixed(2)} km/L (
                              {uphillFuelEconomy.effective_mpg.toFixed(2)} MPG)
                            </span>
                          )}
                        </div>
                        <p className="co2-gvw-card__note">
                          Physics-adjusted from GVW ({Math.round(gvwFuelEconomy.gvw_kg).toLocaleString()} kg) + Aero ({gvwFuelEconomy.p_aero_kw.toFixed(1)} kW) + Roll ({gvwFuelEconomy.p_roll_kw.toFixed(1)} kW, C_rr {gvwFuelEconomy.c_rr}){gvwFuelEconomy.p_grade_kw > 0 ? ` + +${gvwFuelEconomy.uphill_grade_pct.toFixed(1)}% Grade (${gvwFuelEconomy.p_grade_kw.toFixed(1)} kW)` : ''}.
                        </p>
                      </div>
                    )}
                  </section>

                  {/* ABOVE THE FOLD 4: Law 10 Hazmat Guard Single Crisp Green Shield Row */}
                  <section className="proof-section">
                    <div className="law10-shield-row">
                      <span className="law10-shield-row__left">
                        <ShieldCheck size={15} aria-hidden="true" />
                        <span>
                          Law 10: 3PL Hazmat Policy{' '}
                          {scenario.laws10Status?.hazmat_segregation === 'passed'
                            ? 'Segregation Pass'
                            : 'Guard Armed'}
                        </span>
                      </span>
                      {standaloneHazmat && (
                        <button
                          type="button"
                          className="law10-preview-btn"
                          aria-expanded={hazmatPreviewOpen}
                          onClick={() => setHazmatPreviewOpen((v) => !v)}
                        >
                          {hazmatPreviewOpen ? 'Hide 3+5.1' : 'Class 3+5.1 Test'}
                        </button>
                      )}
                    </div>

                    {hazmatPreviewOpen && standaloneHazmat && (
                      <div className="vd-overload-receipt" role="note">
                        <div className="vd-overload-receipt__head">
                          <span className="vd-overload-receipt__title">
                            Standalone Class {standaloneHazmat.offendingBoxIds.join(' + ')} Rejected
                          </span>
                          <span className="proof-status proof-status--crimson mono">
                            {standaloneHazmat.violationType}
                          </span>
                        </div>
                        <p className="vd-overload-receipt__body mono">
                          PackTensor 3PL policy (49 CFR §177.848(d) Table O for 3+5.1 upgraded to
                          project X) rejected in {standaloneHazmat.verifyMsMedian.toFixed(3)} ms
                          median (max {standaloneHazmat.maxMs.toFixed(3)} ms, n=
                          {standaloneHazmat.samplesCount}, non-guaranteed worst-case).
                        </p>
                      </div>
                    )}
                  </section>

                  {/* SINGLE QUIET COLLAPSED NATIVE <details>: 100% Audit & Interactive Content */}
                  <details className="sheet-details" id="vehicle-details-disclosure">
                    <summary className="sheet-details__summary">
                      <span>Details, 10 Axle Groups, Tires, PSD &amp; Scope</span>
                      <ChevronRight className="sheet-details__chevron" size={14} aria-hidden="true" />
                    </summary>

                    <div className="sheet-details__body">
                      {/* 1. Cab & Fuel Mass Breakdown + 20t Front-Heavy Axle Overload Receipt */}
                      <section className="proof-section">
                        <div className="proof-section__head">
                          <h4 className="proof-section__title">
                            Cab mass equilibrium ({activeSubmission.name})
                          </h4>
                          <span className="erp-sub-metric mono">
                            Fuel +{activeFuelState.axles.diesel_kg} kg
                          </span>
                        </div>
                        <p className="erp-note mono">
                          {cabType === 'day_cab'
                            ? `Day Cab Dry 7,257 kg, 85 kg Driver LHD (-600 mm) + 25 kg gear, Fuel +${activeFuelState.axles.diesel_kg} kg`
                            : `Sleeper Dry 8,391 kg, 85 kg Driver LHD (-600 mm) + 95 kg bunk/supplies, Fuel +${activeFuelState.axles.diesel_kg} kg`}
                          {activeFuelState.axles.reefer_diesel_kg > 0
                            ? `, Reefer +${activeFuelState.axles.reefer_diesel_kg} kg`
                            : ''}
                        </p>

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

                      {/* 2. 23 U.S.C. §127 10-Group Federal Bridge Formula B Table */}
                      <section className="proof-section">
                        <div className="proof-section__head">
                          <h4 className="proof-section__title">
                            Federal Bridge Formula B (23 U.S.C. §127)
                          </h4>
                          <span
                            className={`proof-status mono ${
                              activeFuelState.bridge.passed
                                ? 'proof-status--emerald'
                                : 'proof-status--crimson'
                            }`}
                          >
                            {
                              BRIDGE_GROUP_ORDER.filter(
                                (k) => activeFuelState.bridge.groups[k]?.pass,
                              ).length
                            }
                            /{BRIDGE_GROUP_ORDER.length} Groups Pass
                          </span>
                        </div>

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
                                    <td className="mono">
                                      {Math.round(g.actual_kg).toLocaleString()}
                                    </td>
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

                      {/* 3. Corridor Grade Braking & Friction Detailed Telemetry */}
                      <section className="proof-section">
                        <div className="proof-section__head">
                          <h4 className="proof-section__title">
                            Corridor grade braking ({GRADE_FULL_LABELS[gradeProfile]})
                          </h4>
                          <span
                            className={`proof-status mono ${
                              activeGrade.valid ? 'proof-status--emerald' : 'proof-status--amber'
                            }`}
                          >
                            {activeGrade.braking_g.toFixed(3)} g
                          </span>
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
                              {gradeLashDelta > 0
                                ? ` (+${gradeLashDelta.toLocaleString()} daN vs Flat)`
                                : ''}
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
                                Downhill Grade Tipping Advisory ({GRADE_FULL_LABELS[gradeProfile]})
                              </span>
                              <span className="proof-status proof-status--amber mono">
                                {activeGrade.violation_type ?? 'road_tipping'}
                              </span>
                            </div>
                            <p className="vd-advisory__body">
                              On {activeGrade.grade_pct.toFixed(1)}% descent, effective forward demand
                              rises to{' '}
                              <strong className="mono">{activeGrade.braking_g.toFixed(3)} g</strong>{' '}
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

                      {/* 4. Tires (295/75R22.5 @ 110 PSI), Suspension PSD & ISO 1496-1 Floor/Lashing */}
                      <section className="proof-section">
                        <div className="proof-section__head">
                          <h4 className="proof-section__title">
                            Tires ({activeFuelState.tires.size} @ {activeFuelState.tires.cold_psi} PSI)
                            &amp; ASTM D4169 PSD
                          </h4>
                          <div className="vd-mini-seg" role="group" aria-label="Active suspension profile">
                            <button
                              type="button"
                              className="vd-mini-seg__btn"
                              aria-pressed={suspensionType === 'air_ride'}
                              onClick={() => onSuspensionTypeChange('air_ride')}
                            >
                              Air-Ride
                            </button>
                            <button
                              type="button"
                              className="vd-mini-seg__btn"
                              aria-pressed={suspensionType === 'leaf_spring'}
                              onClick={() => onSuspensionTypeChange('leaf_spring')}
                            >
                              Leaf-Spring
                            </button>
                          </div>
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

                      {/* 5. Rigid-Body Inertia, SAE J1252 Drag & 50 mph Crosswind Advisory */}
                      <section className="proof-section">
                        <div className="proof-section__head">
                          <h4 className="proof-section__title">
                            Rigid-body inertia &amp; SAE J1252 aero
                          </h4>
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

                        <div
                          className="vd-advisory"
                          role="note"
                          aria-label="Crosswind rollover advisory"
                        >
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

                      {/* 6. Full EPA SmartWay / GLEC & Law 10 Methodology & Scope */}
                      <section className="proof-section">
                        <div className="proof-section__head">
                          <h4 className="proof-section__title">
                            EPA SmartWay / GLEC &amp; Law 10 methodology
                          </h4>
                        </div>
                        {carbonReport && carbonReport.comparison_available && (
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
                              <span className="step-focus-key">
                                EPA TTW CO₂ (10.180 kg CO₂/US gal)
                              </span>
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
                                Law 10 scope (49 CFR §177.848(d) vs 3PL policy)
                              </span>
                              <span className="step-focus-val mono">
                                Fed O (3+5.1) → 3PL X; 600 / 1,000 mm &amp; FOOD_PHARMA = project policy
                              </span>
                            </div>
                          </div>
                        )}
                        <p className="erp-note">
                          Modeled Reference from EPA 10.180 kg CO₂/US gal (TTW) and illustrative
                          GLEC-style 1.20× WTW reference (12.216 kg/gal); editable MPG and lane
                          distance, not a carrier-audited Scope 3 certificate. Law 10 is PackTensor
                          3PL screening only: 49 CFR §177.848(d) Table lists Class 3 + 5.1 as
                          federal &ldquo;O&rdquo; (prevent mixing if packages leak), upgraded by
                          PackTensor conservative policy to &ldquo;X&rdquo;; 600 / 1,000 mm buffers
                          and FOOD_PHARMA rules are project policies and do not alone certify
                          federal compliance or containment.
                          {standaloneHazmat
                            ? ` Standalone Law 10 3PL policy (Class ${standaloneHazmat.offendingBoxIds.join(' + ')}) rejection (${standaloneHazmat.violationType}): ${standaloneHazmat.verifyMsMedian.toFixed(3)} ms median (max ${standaloneHazmat.maxMs.toFixed(3)} ms, n=${standaloneHazmat.samplesCount}, non-guaranteed worst-case).`
                            : ''}
                        </p>
                      </section>
                    </div>
                  </details>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </dialog>
  );
};
