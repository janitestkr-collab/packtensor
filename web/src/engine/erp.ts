import type { LoadingStep, RawBoxSpec, RawManifest, RawPlacement } from '../data/schema';
import { FRICTION_MU, verifyRawLayout } from './verifier.ts';

export const CARTON_LIMIT = 40;

export function cartonLimitError(rows: { qty: number }[]): string | null {
  const total = rows.reduce((n, row) => n + row.qty, 0);
  const excess = total - CARTON_LIMIT;
  return excess > 0
    ? `${total} cartons · ${excess} carton${excess === 1 ? '' : 's'} over the ${CARTON_LIMIT}-carton limit. Reduce quantities before packing or importing a dispatch.`
    : null;
}

type DispatchStep = Pick<LoadingStep, 'step' | 'box_id' | 'stop_seq' | 'pos_mm' | 'size_mm' | 'cumulative_kg'>;

export interface DispatchSheet {
  order_id: string;
  trucks: DispatchStep[][];
  unassigned: { box_id: string; reason: string }[];
  baseline_trucks: number | null;
}

// /v1/pack flattens single-truck results. Never infer the fleet from the 3D preview.
export function reconcileDispatch(order: RawManifest, json: string): DispatchSheet {
  const data = JSON.parse(json);
  if (!order.name.trim() || data?.order_id !== order.name) {
    throw new Error('Order ID mismatch or missing. Export a fresh response for this order.');
  }
  const count = data.trucks_required;
  const sequences = count === 1 ? [data.loading_sequence] : data.loading_sequence;
  const layouts = count === 1 ? [data.layout] : data.layout;
  const checks = count === 1 ? [data.verification] : data.verification;
  const remaining = new Map(order.boxes.map(b => [b.id, b]));
  if (!Number.isInteger(count) || count < 1 || count > remaining.size ||
      order.boxes.length !== remaining.size || remaining.size > CARTON_LIMIT ||
      ![sequences, layouts, checks].every(v => Array.isArray(v) && v.length === count)) {
    throw new Error('Invalid truck count, duplicate order IDs or incomplete fleet data.');
  }
  const trucks: DispatchStep[][] = [];
  for (let i = 0; i < count; i++) {
    const steps: DispatchStep[] = sequences[i];
    const layout: RawPlacement[] = layouts[i];
    if (!Array.isArray(steps) || !steps.length || !Array.isArray(layout) ||
        layout.length !== steps.length || checks[i]?.valid !== true ||
        !verifyRawLayout({ ...order, boxes: [...remaining.values()] }, layout).valid) {
      throw new Error(`Truck ${i + 1} has an incomplete or invalid layout for this shipment.`);
    }
    let mass = 0;
    trucks.push(steps.map((s, index) => {
      const box = remaining.get(s?.box_id);
      const placed = layout.find(p => p.id === s?.box_id);
      if (!box || !placed) throw new Error(`Truck ${i + 1} has a duplicate or unknown carton.`);
      mass += box.kg;
      if (s.step !== index + 1 || s.stop_seq !== (box.stop_seq ?? 1) || s.cumulative_kg !== mass ||
          JSON.stringify(s.pos_mm) !== JSON.stringify(placed.pos) ||
          JSON.stringify(s.size_mm) !== JSON.stringify(placed.size)) {
        throw new Error(`Check loading step ${index + 1} on truck ${i + 1} against the order and layout.`);
      }
      remaining.delete(box.id);
      return { step: s.step, box_id: box.id, stop_seq: s.stop_seq, cumulative_kg: mass,
        pos_mm: placed.pos, size_mm: placed.size };
    }));
  }
  const unassigned = [...remaining.keys()].map(box_id => ({ box_id, reason: 'Missing from gateway loading sequences' }));
  const c = data.carbon;
  const baseline = c?.baseline_trucks;
  const comparable = !unassigned.length && c?.comparison_available === true && c.trucks === count &&
    c.payload_kg === order.boxes.reduce((kg, b) => kg + b.kg, 0) &&
    Number.isInteger(baseline) && baseline >= 1 && baseline <= order.boxes.length &&
    c.trucks_saved === baseline - count;
  return { order_id: order.name, trucks, unassigned, baseline_trucks: comparable ? baseline : null };
}

export function dispatchQuote(sheet: DispatchSheet, rate: number) {
  const cents = Math.round(rate * 100);
  if (sheet.unassigned.length || sheet.baseline_trucks === null || !Number.isSafeInteger(cents * CARTON_LIMIT) ||
      cents <= 0 || cents / 100 !== rate) return null;
  return {
    rate_usd_per_truck: rate,
    total_usd: sheet.trucks.length * cents / 100,
    savings_vs_ffd_usd: (sheet.baseline_trucks - sheet.trucks.length) * cents / 100,
  };
}

export type ErpFormatId = 'edi204' | 'shopify' | 'csv';

export interface ErpSamplePreset {
  id: ErpFormatId;
  label: string;
  shortLabel: string;
  sourceFile: string;
  description: string;
  payload: string;
}

export interface ParsedErpManifest {
  format: ErpFormatId;
  name: string;
  equipmentLabel: string;
  coldChain: boolean;
  container: [number, number, number];
  maxPayloadKg: number;
  reeferMaxLoadHeightMm: number | null;
  boxes: RawBoxSpec[];
  totalUnits: number;
  totalMassKg: number;
  stopCount: number;
}

const DRY_CONTAINER: [number, number, number] = [12032, 2352, 2698];
const REEFER_CONTAINER: [number, number, number] = [11583, 2286, 2544];

/**
 * Verbatim ERP partner samples synced from `subnet/samples/`.
 */
export const ERP_SAMPLES: Record<ErpFormatId, ErpSamplePreset> = {
  edi204: {
    id: 'edi204',
    label: 'ANSI X12 EDI 204',
    shortLabel: 'EDI 204',
    sourceFile: 'subnet/samples/tender.edi',
    description: '40ft Reefer motor carrier load tender (ST*204, N7*RE, multi-stop S5/LAD/L5)',
    payload: [
      'ST*204*0001~',
      'B2**ABCD**LD-204-7782**PP~',
      'B2A*00~',
      'N7*PTLU*483927*********RE****04000~',
      'S5*1*LD~',
      'N1*SF*PACIFIC COLD STORAGE~',
      'S5*2*UL~',
      'N1*ST*HARBOR DISTRIBUTION~',
      'LAD*PLT*2*K*320***SK*ICE-A~',
      'L5*1*INSULATED PALLET 1200X1000X1140 MM~',
      'S5*3*UL~',
      'N1*ST*CENTRAL PHARMACY~',
      'LAD*PLT*2*K*350***SK*ICE-B~',
      'L5*2*INSULATED PALLET 1200X1000X1180 MM~',
      'SE*15*0001~',
    ].join('\n'),
  },
  shopify: {
    id: 'shopify',
    label: 'Shopify Fulfillment JSON',
    shortLabel: 'Shopify JSON',
    sourceFile: 'subnet/samples/fulfillment.json',
    description: 'Fulfillment order line items with exact grams, mm dimensions, fragile & stop_seq',
    payload: JSON.stringify(
      {
        fulfillment_order: {
          id: 81720,
          order_id: 452913,
          status: 'open',
          line_items: [
            {
              id: 381,
              sku: 'MUG-12',
              quantity: 3,
              grams: 12850,
              dimensions_mm: [600, 400, 320],
              fragile: true,
              stop_seq: 1,
            },
            {
              id: 382,
              sku: 'LINEN-04',
              quantity: 2,
              grams: 18000,
              dimensions_mm: { length: 800, width: 600, height: 480 },
              max_load_kg: 45,
              fragile: false,
              stop_seq: 2,
            },
          ],
        },
      },
      null,
      2,
    ),
  },
  csv: {
    id: 'csv',
    label: 'WMS / SAP CSV',
    shortLabel: 'WMS CSV',
    sourceFile: 'subnet/samples/wms.csv',
    description: 'Strict 11-column warehouse manifest (GMA/EUR pallets & cartons, friction pairs)',
    payload: [
      'id,qty,length_mm,width_mm,height_mm,kg,max_load_kg,rotations,stop_seq,material,item_class',
      'GMA-BULK,2,1219,1016,1100,520,630,2,3,wood_on_wood,pallet',
      'EUR-RETAIL,2,1200,800,960,275,0,2,2,metal_on_wood,crate',
      'CASE-DRY,4,600,400,380,24,40,2,1,carton_on_plywood,carton',
    ].join('\n'),
  },
};

export const ERP_FORMAT_ORDER: ErpFormatId[] = ['edi204', 'shopify', 'csv'];

const CSV_FIELDS = [
  'id',
  'qty',
  'length_mm',
  'width_mm',
  'height_mm',
  'kg',
  'max_load_kg',
  'rotations',
  'stop_seq',
  'material',
  'item_class',
];

function parseWholeInt(value: unknown, label = 'number'): number {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    return value;
  }
  if (typeof value === 'string' && /^[0-9]{1,12}$/.test(value.trim())) {
    return Number.parseInt(value.trim(), 10);
  }
  throw new Error(`Expected whole non-negative integer for ${label}`);
}

function appendUnits(
  boxes: RawBoxSpec[],
  sku: unknown,
  qtyRaw: unknown,
  dimsRaw: unknown,
  kgRaw: unknown,
  opts: {
    limit?: unknown;
    rotations?: unknown;
    stop?: unknown;
    material?: string;
    kind?: string;
  } = {},
) {
  const qty = parseWholeInt(qtyRaw, 'quantity');
  if (qty < 1 || qty > CARTON_LIMIT - boxes.length || typeof sku !== 'string' || !sku.trim()) {
    throw new Error('Invalid SKU or quantity (max 40 units per container manifest)');
  }

  let dimsArr: unknown[];
  if (Array.isArray(dimsRaw)) {
    dimsArr = dimsRaw;
  } else if (dimsRaw && typeof dimsRaw === 'object') {
    const d = dimsRaw as Record<string, unknown>;
    dimsArr = [d.length, d.width, d.height];
  } else {
    throw new Error(`Missing exact mm dimensions for ${sku}`);
  }
  if (dimsArr.length !== 3) {
    throw new Error(`Expected 3 dimensions [L, W, H] in mm for ${sku}`);
  }
  const size: [number, number, number] = [
    parseWholeInt(dimsArr[0], 'length_mm'),
    parseWholeInt(dimsArr[1], 'width_mm'),
    parseWholeInt(dimsArr[2], 'height_mm'),
  ];
  if (size[0] <= 0 || size[1] <= 0 || size[2] <= 0) {
    throw new Error(`Dimensions must be > 0 mm for ${sku}`);
  }

  const kg = parseWholeInt(kgRaw, 'kg');
  if (kg <= 0) throw new Error(`Weight must be > 0 kg for ${sku}`);

  const maxLoadKg = parseWholeInt(opts.limit ?? 0, 'max_load_kg');
  const rotations = parseWholeInt(opts.rotations ?? 2, 'rotations');
  if (rotations !== 2 && rotations !== 6) {
    throw new Error(`Unsupported rotations (${rotations}); expected 2 or 6`);
  }
  const stopSeq = parseWholeInt(opts.stop ?? 1, 'stop_seq');
  if (stopSeq < 1) throw new Error(`stop_seq must be >= 1 for ${sku}`);

  const material = opts.material ?? 'carton_on_plywood';
  if (!(material in FRICTION_MU)) {
    throw new Error(`Unsupported friction material: ${material}`);
  }

  const kind = opts.kind ?? 'carton';
  const cleanSku = sku.trim();

  for (let i = 0; i < qty; i++) {
    const key = qty === 1 ? cleanSku : `${cleanSku}-${String(i + 1).padStart(3, '0')}`;
    boxes.push({
      id: key,
      size,
      kg,
      max_load_kg: maxLoadKg,
      rotations,
      stop_seq: stopSeq,
      material,
      item_class: kind,
    });
  }
}

function finalizeManifest(
  format: ErpFormatId,
  name: string,
  boxes: RawBoxSpec[],
  coldChain: boolean,
): ParsedErpManifest {
  if (boxes.length === 0) {
    throw new Error('No cargo units parsed from payload');
  }
  if (new Set(boxes.map(b => b.id)).size !== boxes.length) {
    throw new Error('Each carton ID must be unique.');
  }
  const container: [number, number, number] = coldChain
    ? [...REEFER_CONTAINER]
    : [...DRY_CONTAINER];
  const maxPayloadKg = coldChain ? 27700 : 26480;
  const reeferMaxLoadHeightMm = coldChain ? 2420 : null;
  const totalMassKg = boxes.reduce((acc, b) => acc + b.kg, 0);
  const stopCount = new Set(boxes.map((b) => b.stop_seq ?? 1)).size;

  return {
    format,
    name,
    equipmentLabel: coldChain ? 'ISO 40ft Reefer (RE)' : 'ISO 40ft High-Cube (DV)',
    coldChain,
    container,
    maxPayloadKg,
    reeferMaxLoadHeightMm,
    boxes,
    totalUnits: boxes.length,
    totalMassKg,
    stopCount,
  };
}

/**
 * Mirrors `subnet/packtensor/erp.py::parse_csv`.
 */
export function parseWmsCsv(raw: string): ParsedErpManifest {
  const cleaned = raw.replace(/^\uFEFF/, '').trim();
  if (!cleaned) throw new Error('Empty WMS CSV payload');
  const lines = cleaned.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) throw new Error('WMS CSV requires a header row and at least one item row');

  const headers = lines[0].split(',').map((h) => h.trim());
  const sortedHeaders = [...headers].sort();
  const sortedExpected = [...CSV_FIELDS].sort();
  if (
    sortedHeaders.length !== sortedExpected.length ||
    sortedHeaders.some((h, i) => h !== sortedExpected[i])
  ) {
    throw new Error(`Invalid WMS header; expected: ${CSV_FIELDS.join(',')}`);
  }

  const boxes: RawBoxSpec[] = [];
  for (let r = 1; r < lines.length; r++) {
    const cols = lines[r].split(',').map((c) => c.trim());
    if (cols.length !== headers.length) {
      throw new Error(`Invalid WMS row ${r}: column count mismatch`);
    }
    const row: Record<string, string> = {};
    headers.forEach((h, idx) => {
      row[h] = cols[idx];
    });
    appendUnits(
      boxes,
      row.id,
      row.qty,
      [row.length_mm, row.width_mm, row.height_mm],
      row.kg,
      {
        limit: row.max_load_kg,
        rotations: row.rotations,
        stop: row.stop_seq,
        material: row.material,
        kind: row.item_class,
      },
    );
  }
  return finalizeManifest('csv', 'WMS shipment', boxes, false);
}

/**
 * Mirrors `subnet/packtensor/erp.py::parse_shopify`.
 */
export function parseShopifyJson(raw: string): ParsedErpManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Invalid JSON syntax in Shopify fulfillment order');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Expected Shopify fulfillment order JSON object');
  }
  const root = parsed as Record<string, unknown>;
  const order = (root.fulfillment_order ?? root) as Record<string, unknown>;
  if (!order || typeof order !== 'object' || !Array.isArray(order.line_items)) {
    throw new Error('Missing fulfillment_order.line_items array');
  }
  const orderId = order.order_id;
  if (
    (typeof orderId !== 'string' && typeof orderId !== 'number') ||
    (typeof orderId === 'number' && !Number.isSafeInteger(orderId)) ||
    !String(orderId).trim()
  ) {
    throw new Error('Missing order_id in Shopify fulfillment order');
  }

  const boxes: RawBoxSpec[] = [];
  for (const lineRaw of order.line_items) {
    if (!lineRaw || typeof lineRaw !== 'object') {
      throw new Error('Invalid line item object');
    }
    const line = lineRaw as Record<string, unknown>;
    const fragile = line.fragile ?? false;
    if (typeof fragile !== 'boolean') {
      throw new Error('Line item fragile field must be boolean');
    }
    const grams = parseWholeInt(line.grams, 'grams');
    if (grams <= 0) throw new Error('Line item grams must be > 0');
    const kg = Math.floor((grams + 999) / 1000);
    appendUnits(boxes, line.sku, line.quantity, line.dimensions_mm, kg, {
      limit: fragile ? 0 : (line.max_load_kg ?? 0),
      stop: line.stop_seq ?? 1,
      material: typeof line.material === 'string' ? line.material : 'carton_on_plywood',
      kind: fragile ? 'fragile' : 'carton',
    });
  }
  return finalizeManifest('shopify', `Order #${String(orderId)}`, boxes, false);
}

/**
 * Mirrors `subnet/packtensor/erp.py::parse_edi204`.
 */
export function parseEdi204(raw: string): ParsedErpManifest {
  const segments = raw
    .split('~')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => s.split('*'));

  const starts = segments.reduce<number[]>((acc, s, i) => (s[0] === 'ST' ? [...acc, i] : acc), []);
  const ends = segments.reduce<number[]>((acc, s, i) => (s[0] === 'SE' ? [...acc, i] : acc), []);
  if (starts.length !== 1 || ends.length !== 1 || starts[0] >= ends[0]) {
    throw new Error('Expected exactly one X12 4010 ST/SE transaction envelope');
  }

  const tx = segments.slice(starts[0], ends[0] + 1);
  if (
    tx[0].length < 3 ||
    tx[0][1] !== '204' ||
    tx[tx.length - 1].length < 3 ||
    tx[tx.length - 1][2] !== tx[0][2] ||
    parseWholeInt(tx[tx.length - 1][1], 'SE segment count') !== tx.length
  ) {
    throw new Error('Invalid X12 204 envelope control number or segment count');
  }

  let name: string | null = null;
  let equip: string | null = null;
  const stops = new Map<
    number,
    { reason: string; loads: string[][]; descriptions: string[][] }
  >();
  let currentStop: number | null = null;

  for (const seg of tx) {
    const f = [...seg, ...Array(16).fill('')];
    if (f[0] === 'B2') {
      if (name !== null) throw new Error('Duplicate B2 tender header');
      name = f[4];
    } else if (f[0] === 'N7') {
      if (
        equip !== null ||
        (f[11] !== 'DV' && f[11] !== 'RE') ||
        (f[15] !== '04000' && f[15] !== '4000')
      ) {
        throw new Error('Expected one 40ft DV or RE equipment segment (N7)');
      }
      equip = f[11];
    } else if (f[0] === 'S5') {
      const stopNum = parseWholeInt(f[1], 'S5 stop number');
      const reason = f[2];
      if (
        stopNum < 1 ||
        !['LD', 'CL', 'PL', 'UL', 'CU', 'PU'].includes(reason) ||
        stops.has(stopNum)
      ) {
        throw new Error(`Invalid or duplicate S5 stop (${f[1]} ${reason})`);
      }
      currentStop = stopNum;
      stops.set(stopNum, { reason, loads: [], descriptions: [] });
    } else if (f[0] === 'LAD' || f[0] === 'L5') {
      if (currentStop === null) throw new Error(`${f[0]} segment appeared before S5 stop`);
      const entry = stops.get(currentStop)!;
      if (f[0] === 'LAD') entry.loads.push(f);
      else entry.descriptions.push(f);
    }
  }

  if (!name || !equip) {
    throw new Error('Missing B2 shipment ID or N7 40ft equipment code');
  }

  const boxes: RawBoxSpec[] = [];
  for (const [stopNum, entry] of stops.entries()) {
    if (['LD', 'CL', 'PL'].includes(entry.reason)) {
      continue; // Delivery records are authoritative; never double-count pickups
    }
    if (entry.loads.length === 0 || entry.loads.length !== entry.descriptions.length) {
      throw new Error(`Stop ${stopNum}: each delivery requires matching LAD and L5 segments`);
    }
    for (let i = 0; i < entry.loads.length; i++) {
      const lad = entry.loads[i];
      const desc = entry.descriptions[i];
      const match = /\b(\d+)\s*X\s*(\d+)\s*X\s*(\d+)\s*MM\b/i.exec(desc[2]);
      if (!match || (lad[3] !== 'K' && lad[3] !== 'L') || !lad[7] || !lad[8]) {
        throw new Error(`Stop ${stopNum}: missing explicit mm dimensions, SKU, or weight unit`);
      }
      const unitWeight = parseWholeInt(lad[4], 'LAD weight');
      const kg =
        lad[3] === 'K'
          ? unitWeight
          : Number((BigInt(unitWeight) * 45359237n + 99999999n) / 100000000n);
      appendUnits(boxes, lad[8], lad[2], [match[1], match[2], match[3]], kg, {
        stop: stopNum,
        material: lad[1] === 'PLT' ? 'wood_on_wood' : 'carton_on_plywood',
        kind: lad[1],
      });
    }
  }

  return finalizeManifest('edi204', name, boxes, equip === 'RE');
}

export function parseErpPayload(format: ErpFormatId, raw: string): ParsedErpManifest {
  if (format === 'edi204') return parseEdi204(raw);
  if (format === 'shopify') return parseShopifyJson(raw);
  return parseWmsCsv(raw);
}

export function loadingStepsToCsv(steps: LoadingStep[]): string {
  const header = [
    'step',
    'box_id',
    'stop_seq',
    'x_mm',
    'y_mm',
    'z_mm',
    'dx_mm',
    'dy_mm',
    'dz_mm',
    'cumulative_kg',
    'blocked_neg_x',
    'blocked_pos_x',
    'blocked_neg_y',
    'blocked_pos_y',
    'lashing_daN',
  ].join(',');

  const rows = steps.map((s) =>
    [
      s.step,
      s.box_id,
      s.stop_seq,
      s.pos_mm[0],
      s.pos_mm[1],
      s.pos_mm[2],
      s.size_mm[0],
      s.size_mm[1],
      s.size_mm[2],
      s.cumulative_kg,
      s.blocking['-x'],
      s.blocking['+x'],
      s.blocking['-y'],
      s.blocking['+y'],
      s.lashing_daN,
    ].join(','),
  );
  return [header, ...rows].join('\n');
}

export function triggerFileDownload(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
