import { spawn } from 'node:child_process';
import { writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = resolve(__dirname, '..');
const TMP_PROFILE = 'D:\\slave2-work\\tmp\\chrome-e2e-stage510-profile';
const PORT = 4186;
const CDP_PORT = 9236;
const CHROME_EXE = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForHttp(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return res;
    } catch {
      // retry
    }
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

class CDPClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    await new Promise((resolveOpen, rejectOpen) => {
      this.ws.addEventListener('open', resolveOpen, { once: true });
      this.ws.addEventListener('error', rejectOpen, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve: res, reject: rej } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message));
        else res(msg.result);
      } else if (msg.method && this.listeners.has(msg.method)) {
        for (const fn of this.listeners.get(msg.method)) fn(msg.params);
      }
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolveSend, rejectSend) => {
      this.pending.set(id, { resolve: resolveSend, reject: rejectSend });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Eval error: ${res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }

  async key(key, code, keyCode) {
    await this.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key,
      code,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
      ...(key === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : {}),
    });
    if (key === 'Enter') {
      await this.send('Input.dispatchKeyEvent', {
        type: 'char',
        text: '\r',
        unmodifiedText: '\r',
      });
    }
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
    });
  }

  async clickAt(x, y) {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: 'none',
    });
    await sleep(40);
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
    await sleep(40);
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
  }

  async screenshot(filename) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    const outPath = resolve(WEB_DIR, filename);
    writeFileSync(outPath, Buffer.from(data, 'base64'));
    return outPath;
  }

  close() {
    this.ws.close();
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

async function waitForAppReady(cdp, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const ready = await cdp.eval(`(() => Boolean(
        document.querySelector('canvas') &&
        document.querySelectorAll('.miner-btn').length === 4 &&
        document.querySelector('.inspector-card__headline') &&
        document.querySelector('.companion-card') &&
        document.querySelector('.erp-plan-btn')
      ))()`);
      if (ready) {
        await sleep(650);
        return;
      }
    } catch {
      // navigating
    }
    await sleep(250);
  }
  throw new Error('Timed out waiting for PackTensor Stage 5.8 app & WebGL canvas to mount');
}

mkdirSync(TMP_PROFILE, { recursive: true });

const preview = spawn(
  process.execPath,
  [
    resolve(WEB_DIR, 'node_modules/vite/bin/vite.js'),
    'preview',
    '--host',
    '127.0.0.1',
    '--port',
    String(PORT),
    '--strictPort',
  ],
  { cwd: WEB_DIR, stdio: 'ignore' },
);

const chrome = spawn(
  CHROME_EXE,
  [
    '--headless=new',
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${TMP_PROFILE}`,
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--enable-webgl',
    '--enable-unsafe-swiftshader',
    '--ignore-gpu-blocklist',
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1440,900',
    'about:blank',
  ],
  { stdio: 'ignore' },
);

const report = {
  timestamp: new Date().toISOString(),
  origin: `http://127.0.0.1:${PORT}`,
  pass1_macro: {},
  pass2_meso: {},
  pass3_micro: {},
  network: {
    local4xx5xx: [],
    externalFailedOutsideOfflineTest: [],
  },
  consoleErrors: [],
  pageErrors: [],
  screenshots: [],
};

let expectBlockedRpc = false;

try {
  await waitForHttp(`http://127.0.0.1:${PORT}/`);
  const targetsRes = await waitForHttp(`http://127.0.0.1:${CDP_PORT}/json/list`);
  const targets = await targetsRes.json();
  const pageTarget = targets.find((t) => t.type === 'page') ?? targets[0];
  assert(pageTarget?.webSocketDebuggerUrl, 'No CDP page target found');

  const cdp = new CDPClient(pageTarget.webSocketDebuggerUrl);
  await cdp.connect();

  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Network.enable');

  cdp.on('Runtime.consoleAPICalled', (params) => {
    if (params.type === 'error') {
      const txt = params.args.map((a) => a.value ?? a.description ?? '').join(' ');
      if (expectBlockedRpc && /ERR_FAILED|Failed to load resource|opentensor/i.test(txt)) {
        return;
      }
      report.consoleErrors.push(txt);
    }
  });
  cdp.on('Runtime.exceptionThrown', (params) => {
    report.pageErrors.push(params.exceptionDetails?.text ?? 'Unknown exception');
  });
  cdp.on('Network.responseReceived', (params) => {
    const { url, status } = params.response;
    if (status >= 400) {
      if (url.startsWith(`http://127.0.0.1:${PORT}`)) {
        report.network.local4xx5xx.push({ url, status });
      } else if (!expectBlockedRpc) {
        report.network.externalFailedOutsideOfflineTest.push({ url, status });
      }
    }
  });

  // =========================================================================
  // PASS 1: MACRO (Cold load 1440 -> Scenarios + Reefer -> Replay -> Proof Sheet -> Reload)
  // =========================================================================
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });

  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
  await waitForAppReady(cdp);
  await sleep(1100);

  const cold1440 = await cdp.eval(`(() => ({
    title: document.title,
    bgColor: getComputedStyle(document.body).backgroundColor,
    canvas: !!document.querySelector('canvas'),
    headline: document.querySelector('.inspector-card__headline')?.textContent?.trim(),
    cta: document.querySelector('.primary-cta')?.textContent?.trim(),
    minerCount: document.querySelectorAll('.miner-btn').length,
    diagnosticsToggleText: document.querySelector('.diagnostics-toggle__label')?.textContent?.trim(),
    diagnosticsInitiallyCollapsed: !document.querySelector('#verifier-diagnostics-tray'),
    pipCaption: document.querySelector('.pip-caption__main')?.textContent?.trim(),
    erpBtnText: document.querySelector('.erp-plan-btn')?.textContent?.trim(),
    faviconHref: document.querySelector('link[rel="icon"]')?.getAttribute('href')?.slice(0, 32),
    overflowX: document.documentElement.scrollWidth > window.innerWidth,
  }))()`);
  assert(cold1440.canvas, 'WebGL canvas missing on cold load');
  assert(cold1440.bgColor === 'rgb(245, 245, 247)', `Expected #f5f5f7 studio canvas, got ${cold1440.bgColor}`);
  assert(cold1440.headline === '2 Trucks → 1 Truck', `Unexpected initial headline: ${cold1440.headline}`);
  assert(cold1440.minerCount === 4, `Expected 4 miner rows, got ${cold1440.minerCount}`);
  assert(cold1440.diagnosticsInitiallyCollapsed, 'Diagnostics tray should start collapsed');
  assert(cold1440.diagnosticsToggleText?.includes('10/10 Invariants Pass'), `Unexpected diagnostics toggle: ${cold1440.diagnosticsToggleText}`);
  assert(cold1440.erpBtnText === 'ERP / Plan', `Unexpected ERP button text: ${cold1440.erpBtnText}`);
  assert(cold1440.faviconHref?.startsWith('data:image/svg+xml'), 'Favicon data URI missing');
  assert(!cold1440.overflowX, 'Horizontal overflow on 1440px cold load');
  report.pass1_macro.coldLoad = cold1440;

  // Capture 1440px Stage 5.10 main studio workspace screenshot
  report.screenshots.push(await cdp.screenshot('preview-stage510-1440.png'));

  // Scenario switching (all 3 scenarios) + capture Insulated Pharma Reefer screenshot
  const scenarioReceipts = [];
  for (const label of ['40ft Freight', 'Mixed E-Commerce', 'Insulated Pharma']) {
    const rec = await cdp.eval(`(async () => {
      const btn = [...document.querySelectorAll('.scenario-tab')].find(b => b.textContent.trim() === ${JSON.stringify(label)});
      btn?.click();
      await new Promise(r => setTimeout(r, 750));
      return {
        label: ${JSON.stringify(label)},
        pressed: btn?.getAttribute('aria-pressed'),
        sub: document.querySelector('.inspector-card__sub')?.textContent?.trim(),
        pipSub: document.querySelector('.pip-caption__sub')?.textContent?.trim(),
        callouts: [...document.querySelectorAll('.scene-callout')].map(el => el.textContent?.trim()),
      };
    })()`);
    assert(rec.pressed === 'true', `Scenario ${label} did not activate`);
    scenarioReceipts.push(rec);
    if (label === 'Insulated Pharma') {
      assert(
        rec.callouts.some((c) => c?.includes('2,420 mm Red Load Line')),
        `Insulated Pharma missing 2,420 mm Red Load Line callout: ${JSON.stringify(rec.callouts)}`,
      );
    }
  }
  assert(
    scenarioReceipts[0].sub !== scenarioReceipts[1].sub &&
      scenarioReceipts[1].sub !== scenarioReceipts[2].sub,
    'Scenarios did not switch distinct container specs',
  );

  // Return to 40ft Freight
  await cdp.eval(`(async () => {
    const btn = [...document.querySelectorAll('.scenario-tab')].find(b => b.textContent.trim() === '40ft Freight');
    btn?.click();
    await new Promise(r => setTimeout(r, 350));
  })()`);
  report.pass1_macro.scenarios = scenarioReceipts;

  // Replay 4 Miners -> Winner verification
  const replayRes = await cdp.eval(`(async () => {
    const cta = document.querySelector('.primary-cta');
    cta?.click();
    await new Promise(r => setTimeout(r, 180));
    const midCta = cta?.textContent?.trim();
    const midDisabled = cta?.disabled === true;
    const t0 = Date.now();
    while (cta?.disabled && Date.now() - t0 < 10000) {
      await new Promise(r => setTimeout(r, 150));
    }
    await new Promise(r => setTimeout(r, 260));
    const endCta = cta?.textContent?.trim();
    const winnerPressed = [...document.querySelectorAll('.miner-btn')]
      .find(b => b.textContent.includes('Beam + LNS'))?.getAttribute('aria-pressed');
    const headline = document.querySelector('.inspector-card__headline')?.textContent?.trim();
    return { midCta, midDisabled, endCta, winnerPressed, headline, waitedMs: Date.now() - t0 };
  })()`);
  report.pass1_macro.replayAndWinner = replayRes;
  assert(replayRes.midDisabled, 'CTA not disabled during replay');
  assert(replayRes.winnerPressed === 'true', `Winner Beam + LNS not selected after replay: ${JSON.stringify(replayRes)}`);
  assert(replayRes.headline === '2 Trucks → 1 Truck', `Unexpected winner headline: ${replayRes.headline}`);

  // Proof Sheet open, Stage 5.10 audit, Real-World Benchmarks check, screenshot, and close
  const drawerOpen = await cdp.eval(`(async () => {
    document.querySelector('.rpc-proof-btn')?.click();
    await new Promise(r => setTimeout(r, 900));
    const dialog = document.querySelector('dialog.proof-dialog:not(.erp-dialog)');
    const txt = dialog?.textContent ?? '';
    return {
      isOpen: dialog?.open ?? false,
      title: dialog?.querySelector('#proof-drawer-title')?.textContent?.trim(),
      hasRecomputed4: txt.includes('Recomputed 4/4'),
      hasSybilSvg: !!dialog?.querySelector('.sybil-chart'),
      hasPytest: txt.includes('python -m pytest -q'),
      has219: txt.includes('219/219 Python Engine'),
      has57Plus3: txt.includes('57+3 Python-TS Parity'),
      has118: txt.includes('1.18 ms Median'),
      hasRealBenchmarks:
        txt.includes('Real-world published benchmarks') &&
        txt.includes('BED-BPP First-Bin Fill') &&
        txt.includes('BED-BPP All-Bins Fill') &&
        txt.includes('38→36→34') &&
        txt.includes('OR-Library wtpack1') &&
        txt.includes('6ecc91d9') &&
        txt.includes('5113c10c') &&
        txt.includes('32-ECT') &&
        txt.includes('26,480 kg') &&
        txt.includes('non-guaranteed worst-case'),
      hasHonestNetuid: txt.includes('No live NetUID linked yet'),
      attackJumpCount: dialog?.querySelectorAll('.attack-jump-btn').length ?? 0,
    };
  })()`);
  assert(drawerOpen.isOpen, 'Proof sheet failed to open');
  assert(drawerOpen.hasRecomputed4, 'SHA-256 recompute 4/4 missing');
  assert(drawerOpen.hasSybilSvg, 'Sybil SVG bar chart missing');
  assert(drawerOpen.hasPytest && drawerOpen.has219 && drawerOpen.has57Plus3 && drawerOpen.has118, `Updated Stage 5.10 metrics missing: ${JSON.stringify(drawerOpen)}`);
  assert(drawerOpen.hasRealBenchmarks, `Real-World Benchmarks section or caveats missing: ${JSON.stringify(drawerOpen)}`);
  assert(drawerOpen.attackJumpCount === 6, `Expected 6 attack jump buttons on 40ft Freight, got ${drawerOpen.attackJumpCount}`);

  // Scroll proof sheet body down slightly so Real-World Benchmarks & updated receipts are visible in screenshot
  await cdp.eval(`(() => {
    const body = document.querySelector('dialog.proof-dialog:not(.erp-dialog) .proof-sheet__body');
    if (body) body.scrollTop = body.scrollHeight;
  })()`);
  await sleep(220);
  report.screenshots.push(await cdp.screenshot('preview-stage510-proof.png'));

  const drawerClosed = await cdp.eval(`(async () => {
    document.querySelector('dialog.proof-dialog:not(.erp-dialog) .proof-close-btn')?.click();
    await new Promise(r => setTimeout(r, 260));
    return !(document.querySelector('dialog.proof-dialog:not(.erp-dialog)')?.open ?? false);
  })()`);
  assert(drawerClosed, 'Proof sheet failed to close');
  report.pass1_macro.proofSheet = { ...drawerOpen, closedAfterClick: drawerClosed };

  // Reload stability
  await cdp.send('Page.reload', { ignoreCache: true });
  await sleep(400);
  await waitForAppReady(cdp);
  const afterReload = await cdp.eval(`(() => ({
    canvas: !!document.querySelector('canvas'),
    headline: document.querySelector('.inspector-card__headline')?.textContent?.trim(),
  }))()`);
  assert(afterReload.canvas && afterReload.headline === '2 Trucks → 1 Truck', 'Reload failed');
  report.pass1_macro.reload = afterReload;

  // =========================================================================
  // PASS 2: MESO (PiP/CoG, X-Ray/Explode, Camera, 6+7 Cheaters + 0.8g Tipping, ERP/Plan Dialog, Crate pick, Stress, Copy)
  // =========================================================================

  // 1. Companion Card
  const companionRes = await cdp.eval(`(async () => {
    document.querySelector('.pip-trigger')?.click();
    await new Promise(r => setTimeout(r, 250));
    const headlineOnBaseline = document.querySelector('.inspector-card__headline')?.textContent?.trim();
    const cogBtn = [...document.querySelectorAll('.companion-switch__btn')].find(b => b.textContent.trim() === 'CoG');
    cogBtn?.click();
    await new Promise(r => setTimeout(r, 150));
    const hasCogSvg = !!document.querySelector('.cog-svg');
    const cogReadout = document.querySelector('.cog-readout')?.textContent?.trim();
    const pipTab = [...document.querySelectorAll('.companion-switch__btn')].find(b => b.textContent.trim() === 'PiP');
    pipTab?.click();
    await new Promise(r => setTimeout(r, 150));
    document.querySelector('.pip-trigger')?.click();
    await new Promise(r => setTimeout(r, 250));
    const headlineReturned = document.querySelector('.inspector-card__headline')?.textContent?.trim();
    return { headlineOnBaseline, hasCogSvg, cogReadout, headlineReturned };
  })()`);
  assert(companionRes.headlineOnBaseline === '2 Trucks Required', `PiP click did not jump to Baseline`);
  assert(companionRes.hasCogSvg && companionRes.cogReadout?.includes('%'), 'CoG reticle mode failed');
  assert(companionRes.headlineReturned === '2 Trucks → 1 Truck', 'PiP return click failed');
  report.pass2_meso.companionCard = companionRes;

  // 2. X-Ray toggle & Explode slider
  const cadRes = await cdp.eval(`(async () => {
    const btns = [...document.querySelectorAll('.cad-pill-btn')];
    const xrayBtn = btns.find(b => b.textContent.trim() === 'X-Ray');
    const explodeBtn = btns.find(b => b.textContent.trim().startsWith('Explode'));
    xrayBtn?.click();
    await new Promise(r => setTimeout(r, 180));
    const xrayOn = xrayBtn?.getAttribute('aria-pressed');
    const autoCogOnXray = !!document.querySelector('.cog-svg');
    xrayBtn?.click();
    await new Promise(r => setTimeout(r, 180));
    const xrayOff = xrayBtn?.getAttribute('aria-pressed');

    explodeBtn?.click();
    await new Promise(r => setTimeout(r, 150));
    const slider = document.querySelector('#explode-slider');
    const setVal = (v) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(slider, String(v));
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      slider.dispatchEvent(new Event('change', { bubbles: true }));
    };
    setVal(60);
    await new Promise(r => setTimeout(r, 150));
    const mid = document.querySelector('.explode-popover__label .mono')?.textContent?.trim();
    setVal(0);
    await new Promise(r => setTimeout(r, 150));
    explodeBtn?.click();
    await new Promise(r => setTimeout(r, 150));
    const popoverClosed = !document.querySelector('#explode-slider');
    return { xrayOn, autoCogOnXray, xrayOff, mid, popoverClosed };
  })()`);
  assert(cadRes.xrayOn === 'true' && cadRes.autoCogOnXray && cadRes.xrayOff === 'false', 'X-Ray toggle failed');
  assert(cadRes.mid === '60%' && cadRes.popoverClosed, 'Explode slider failed');
  report.pass2_meso.xrayAndExplode = cadRes;

  // 3. Camera presets
  const camRes = [];
  for (const preset of ['Side', 'Top', 'Dock', 'ISO']) {
    const r = await cdp.eval(`(async () => {
      const btns = [...document.querySelectorAll('.cad-group[aria-label="Camera views"] .cad-pill-btn')];
      const target = btns.find(b => b.textContent.trim() === ${JSON.stringify(preset)});
      target?.click();
      await new Promise(r => setTimeout(r, 200));
      const active = btns.filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.textContent.trim());
      return { clicked: ${JSON.stringify(preset)}, active };
    })()`);
    assert(r.active.length === 1 && r.active[0] === preset, `Camera preset ${preset} failed`);
    camRes.push(r);
  }
  report.pass2_meso.cameraPresets = camRes;

  // 4. Adversarial Cheater: ALL 6 vectors on 40ft Freight + 0.8g Tipping Friction/Blocking/Lashing + Reefer Line on Pharma
  const cheaterVectors = await cdp.eval(`(async () => {
    const cheatBtn = [...document.querySelectorAll('.miner-btn')].find(b => b.textContent.includes('Adversarial Cheater'));
    cheatBtn?.click();
    await new Promise(r => setTimeout(r, 450));
    const diagToggle = document.querySelector('.diagnostics-toggle');
    diagToggle?.click();
    await new Promise(r => setTimeout(r, 180));
    const invariantRows = document.querySelectorAll('#verifier-diagnostics-tray .inv-row').length;
    const pills = [...document.querySelectorAll('.attack-pill')];
    const vectors = [];
    for (const p of pills) {
      p.click();
      await new Promise(r => setTimeout(r, 240));
      vectors.push({
        label: p.textContent.trim(),
        pressed: p.getAttribute('aria-pressed'),
        failedCount: document.querySelectorAll('#verifier-diagnostics-tray .inv-row--fail').length,
        summary: document.querySelector('.attack-summary')?.textContent?.trim(),
        roadText: document.querySelector('.box-inspector__road')?.textContent?.trim() ?? '',
      });
    }
    return { invariantRows, vectors };
  })()`);
  assert(cheaterVectors.invariantRows === 10, `Expected 10 invariant rows, got ${cheaterVectors.invariantRows}`);
  assert(cheaterVectors.vectors.length === 6, `Expected 6 attack vectors on 40ft Freight, got ${cheaterVectors.vectors.length}`);
  for (const v of cheaterVectors.vectors) {
    assert(v.pressed === 'true' && v.failedCount >= 1, `Attack ${v.label} failed check`);
  }
  const tippingRec = cheaterVectors.vectors.find((v) => v.label === '0.8g Tipping');
  assert(
    tippingRec?.roadText.includes('μ=') && tippingRec?.roadText.includes('daN lash') && tippingRec?.roadText.includes('-x'),
    `0.8g Tipping missing friction/blocking/lashing telemetry: ${JSON.stringify(tippingRec)}`,
  );

  // Collapse diagnostics & verify Reefer Line attack on Insulated Pharma
  const pharmaReeferAttack = await cdp.eval(`(async () => {
    document.querySelector('.diagnostics-toggle')?.click();
    await new Promise(r => setTimeout(r, 150));
    const pharmaTab = [...document.querySelectorAll('.scenario-tab')].find(b => b.textContent.trim() === 'Insulated Pharma');
    pharmaTab?.click();
    await new Promise(r => setTimeout(r, 350));
    const cheatBtn = [...document.querySelectorAll('.miner-btn')].find(b => b.textContent.includes('Adversarial Cheater'));
    cheatBtn?.click();
    await new Promise(r => setTimeout(r, 300));
    const pills = [...document.querySelectorAll('.attack-pill')];
    const reeferPill = pills.find(p => p.textContent.trim() === 'Reefer Line');
    reeferPill?.click();
    await new Promise(r => setTimeout(r, 250));
    const summary = document.querySelector('.attack-summary')?.textContent?.trim();
    const freightTab = [...document.querySelectorAll('.scenario-tab')].find(b => b.textContent.trim() === '40ft Freight');
    freightTab?.click();
    await new Promise(r => setTimeout(r, 400));
    return { pillCount: pills.length, hasReeferPill: !!reeferPill, summary };
  })()`);
  assert(pharmaReeferAttack.pillCount === 7 && pharmaReeferAttack.hasReeferPill, `Pharma Reefer Line attack missing: ${JSON.stringify(pharmaReeferAttack)}`);
  report.pass2_meso.cheaterVectors = { ...cheaterVectors, pharmaReeferAttack };

  // 5. ERP / Plan <dialog> (Tab 1: Forklift Loading Stepper + CSV/JSON; Tab 2: EDI 204 / Shopify / WMS + Editable Freight)
  const erpPlanTest = await cdp.eval(`(async () => {
    document.querySelector('.erp-plan-btn')?.click();
    await new Promise(r => setTimeout(r, 450));
    const dialog = document.querySelector('dialog.erp-dialog');
    const slider = dialog?.querySelector('#forklift-step-slider');
    const setVal = (v) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(slider, String(v));
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      slider.dispatchEvent(new Event('change', { bubbles: true }));
    };
    setVal(12);
    await new Promise(r => setTimeout(r, 250));
    const stepBadge = dialog?.querySelector('.proof-status')?.textContent?.trim();
    const stepRows = dialog?.querySelectorAll('.step-row').length ?? 0;
    const exportBtns = [...(dialog?.querySelectorAll('.erp-export-btn') ?? [])].map(b => b.textContent?.trim());

    // Reset to All before switching tab
    dialog?.querySelector('.stepper-reset-btn')?.click();
    await new Promise(r => setTimeout(r, 150));

    // Switch to Tab 2: ERP Import & Freight
    dialog?.querySelector('#tab-erp-sandbox')?.click();
    await new Promise(r => setTimeout(r, 200));
    const sampleResults = [];
    for (const pill of [...(dialog?.querySelectorAll('.erp-sample-pill') ?? [])]) {
      pill.click();
      await new Promise(r => setTimeout(r, 150));
      sampleResults.push({
        label: pill.textContent?.trim(),
        status: dialog?.querySelector('#panel-erp-sandbox .proof-status')?.textContent?.trim(),
        parsedRows: dialog?.querySelectorAll('.erp-parsed-row').length ?? 0,
      });
    }
    // Select EDI 204 again
    dialog?.querySelector('.erp-sample-pill')?.click();
    await new Promise(r => setTimeout(r, 150));
    const freightNote = dialog?.querySelector('#panel-erp-sandbox')?.textContent?.includes('illustrative only') ?? false;

    // Switch to Tab 3: Vehicle & Drive
    dialog?.querySelector('#tab-vehicle-drive')?.click();
    await new Promise(r => setTimeout(r, 260));
    const vdPanel = dialog?.querySelector('#panel-vehicle-drive');
    const getGvwText = () =>
      [...(vdPanel?.querySelectorAll('.axle-bar-item') ?? [])]
        .find((el) => el.textContent?.includes('Gross Vehicle Weight'))
        ?.querySelector('.axle-bar-val')
        ?.textContent?.trim() ?? '';

    const day100Gvw = getGvwText();
    const segBtns = [...(vdPanel?.querySelectorAll('.vd-seg-btn') ?? [])];
    const sleeperBtn = segBtns.find((b) => b.textContent?.includes('Sleeper'));
    const dayBtn = segBtns.find((b) => b.textContent?.includes('Day Cab'));
    const arrivalBtn = segBtns.find((b) => b.textContent?.includes('10% Arrival'));
    const fullBtn = segBtns.find((b) => b.textContent?.includes('100% Fuel'));

    sleeperBtn?.click();
    await new Promise(r => setTimeout(r, 180));
    const sleeper100Gvw = getGvwText();

    arrivalBtn?.click();
    await new Promise(r => setTimeout(r, 180));
    const sleeper10Gvw = getGvwText();

    // Restore Day Cab + 100% Fuel
    dayBtn?.click();
    fullBtn?.click();
    await new Promise(r => setTimeout(r, 180));

    // Stage 5.10 checks: 10-group Bridge Formula table, Corridor Grade selector, EPA/GLEC CO2 inputs, Law 10 Hazmat
    const bridgeRows = vdPanel?.querySelectorAll('table.compact-table tbody tr').length ?? 0;

    const gradeBtns = [...(vdPanel?.querySelectorAll('.vd-grade-btn') ?? [])];
    const gradeReceipts = [];
    for (const gb of gradeBtns) {
      gb.click();
      await new Promise(r => setTimeout(r, 120));
      const panelText = vdPanel?.textContent ?? '';
      gradeReceipts.push({
        label: gb.textContent?.trim(),
        pressed: gb.getAttribute('aria-pressed'),
        hasTippingAdvisory: panelText.includes('Downhill Grade Tipping Advisory'),
      });
    }
    // Leave I-70 Eisenhower 7% selected for Stage 5.10 visual verification
    const i70Btn = gradeBtns.find((b) => b.textContent?.includes('I-70 Eisenhower'));
    i70Btn?.click();
    await new Promise(r => setTimeout(r, 120));

    // Editable EPA/GLEC CO2 & Diesel inputs (default 1000km/7MPG -> custom 500km/10MPG -> invalid 0 -> restore)
    const setNumInput = (el, val) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(el, String(val));
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const kmInput = vdPanel?.querySelector('#carbon-lane-km');
    const mpgInput = vdPanel?.querySelector('#carbon-mpg');
    const defaultCo2Has903 = (vdPanel?.textContent ?? '').includes('903.7 kg CO₂');
    setNumInput(kmInput, '500');
    setNumInput(mpgInput, '10');
    await new Promise(r => setTimeout(r, 120));
    const customCo2Has316 = (vdPanel?.textContent ?? '').includes('316.3 kg CO₂');
    setNumInput(mpgInput, '0');
    await new Promise(r => setTimeout(r, 120));
    const invalidCo2ShowsAlert = !!vdPanel?.querySelector('.erp-error[role="alert"]');
    setNumInput(kmInput, '1000');
    setNumInput(mpgInput, '7');
    await new Promise(r => setTimeout(r, 150));

    const vdText = vdPanel?.textContent ?? '';
    const vehicleCheck = {
      axleBars: vdPanel?.querySelectorAll('.axle-bar-item').length ?? 0,
      bridgeRows,
      day100Gvw,
      sleeper100Gvw,
      sleeper10Gvw,
      gradeReceipts,
      defaultCo2Has903,
      customCo2Has316,
      invalidCo2ShowsAlert,
      hasOverloadReceipt: vdText.includes('17,311.82') && vdText.includes('15,422'),
      hasBridgeFormula10: vdText.includes('Federal Bridge Formula B') && vdText.includes('10/10 Groups Pass') && vdText.includes('2-5 (Inner)'),
      hasTire295: vdText.includes('295/75R22.5') && vdText.includes('110 PSI'),
      hasSuspensionCompare: vdText.includes('Air-Ride 1.5 Hz') && vdText.includes('Leaf-Spring 3.5 Hz'),
      hasFloorAndLashing: vdText.includes('ISO 1496-1 floor bearing') && vdText.includes('ISO 1496-1 lashing'),
      hasInertiaAndAero: vdText.includes('I_xx Roll') && vdText.includes('83.02 kW'),
      hasHonestCrosswindAdvisory:
        vdText.includes('50 mph Crosswind Rollover Advisory') &&
        vdText.includes('Speed Advisory') &&
        !vdText.toLowerCase().includes('certified safe'),
      hasCarbonModeledDisclaimer:
        vdText.includes('Modeled Reference') &&
        vdText.includes('10.180 kg CO₂/US gal') &&
        vdText.includes('not a carrier-audited Scope 3 certificate'),
      hasLaw10Hazmat:
        vdText.includes('Law 10: Hazmat segregation (49 CFR §177.848)') &&
        vdText.includes('hazmat_segregation_prohibited') &&
        vdText.includes('non-guaranteed worst-case'),
    };
    return { isOpen: dialog?.open ?? false, stepBadge, stepRows, exportBtns, sampleResults, freightNote, vehicleCheck };
  })()`);
  assert(erpPlanTest.isOpen, 'ERP / Plan dialog failed to open');
  assert(erpPlanTest.stepBadge === 'Step 12/36' && erpPlanTest.stepRows === 36, `Forklift stepper failed: ${JSON.stringify(erpPlanTest)}`);
  assert(erpPlanTest.exportBtns.includes('Export CSV') && erpPlanTest.exportBtns.includes('Export JSON'), 'Export CSV/JSON buttons missing');
  assert(
    erpPlanTest.sampleResults.length === 3 &&
      erpPlanTest.sampleResults.every((s) => s.status?.startsWith('Parsed ') && s.parsedRows > 0),
    `ERP sample parsing failed: ${JSON.stringify(erpPlanTest.sampleResults)}`,
  );
  assert(erpPlanTest.freightNote, 'Illustrative-only freight label missing');
  assert(
    erpPlanTest.vehicleCheck.axleBars === 4 &&
      erpPlanTest.vehicleCheck.bridgeRows === 10 &&
      erpPlanTest.vehicleCheck.day100Gvw !== erpPlanTest.vehicleCheck.sleeper100Gvw &&
      erpPlanTest.vehicleCheck.sleeper100Gvw !== erpPlanTest.vehicleCheck.sleeper10Gvw &&
      erpPlanTest.vehicleCheck.gradeReceipts.length === 4 &&
      erpPlanTest.vehicleCheck.gradeReceipts[0].hasTippingAdvisory === false &&
      erpPlanTest.vehicleCheck.gradeReceipts[1].hasTippingAdvisory === true &&
      erpPlanTest.vehicleCheck.gradeReceipts[2].hasTippingAdvisory === true &&
      erpPlanTest.vehicleCheck.gradeReceipts[3].hasTippingAdvisory === true &&
      erpPlanTest.vehicleCheck.defaultCo2Has903 &&
      erpPlanTest.vehicleCheck.customCo2Has316 &&
      erpPlanTest.vehicleCheck.invalidCo2ShowsAlert &&
      erpPlanTest.vehicleCheck.hasOverloadReceipt &&
      erpPlanTest.vehicleCheck.hasBridgeFormula10 &&
      erpPlanTest.vehicleCheck.hasTire295 &&
      erpPlanTest.vehicleCheck.hasSuspensionCompare &&
      erpPlanTest.vehicleCheck.hasFloorAndLashing &&
      erpPlanTest.vehicleCheck.hasInertiaAndAero &&
      erpPlanTest.vehicleCheck.hasHonestCrosswindAdvisory &&
      erpPlanTest.vehicleCheck.hasCarbonModeledDisclaimer &&
      erpPlanTest.vehicleCheck.hasLaw10Hazmat,
    `Vehicle & Drive tab check failed: ${JSON.stringify(erpPlanTest.vehicleCheck)}`,
  );

  // Scroll Vehicle & Drive tab to Stage 5.10 Bridge / Grade / CO2 / Hazmat sections and capture screenshot
  await cdp.eval(`(() => {
    const body = document.querySelector('dialog.erp-dialog .proof-sheet__body');
    if (body) body.scrollTop = body.scrollHeight * 0.56;
  })()`);
  await sleep(220);
  report.screenshots.push(await cdp.screenshot('preview-stage510-vehicle.png'));

  await cdp.eval(`(() => {
    const body = document.querySelector('dialog.erp-dialog .proof-sheet__body');
    if (body) body.scrollTop = body.scrollHeight;
  })()`);
  await sleep(220);
  report.screenshots.push(await cdp.screenshot('preview-stage510-vehicle-bottom.png'));

  const erpClosed = await cdp.eval(`(async () => {
    document.querySelector('dialog.erp-dialog .proof-close-btn')?.click();
    await new Promise(r => setTimeout(r, 250));
    return !(document.querySelector('dialog.erp-dialog')?.open ?? false);
  })()`);
  assert(erpClosed, 'ERP / Plan dialog failed to close');
  report.pass2_meso.erpPlanDialog = { ...erpPlanTest, closedAfterClick: erpClosed };

  // 6. Interactive crate click on 3D canvas + road_securement friction/blocking/lashing + close
  let cratePicked = null;
  const probePoints = [
    [680, 450],
    [720, 470],
    [620, 440],
    [770, 490],
    [560, 430],
    [820, 510],
  ];
  for (const [px, py] of probePoints) {
    await cdp.clickAt(px, py);
    await sleep(180);
    const insp = await cdp.eval(`(() => {
      const el = document.querySelector('.box-inspector');
      if (!el || !el.querySelector('.inspector-close')) return null;
      return {
        sku: el.querySelector('.box-inspector__sku')?.textContent?.trim(),
        label: el.querySelector('.box-inspector__label')?.textContent?.trim(),
        road: el.querySelector('.box-inspector__road')?.textContent?.trim(),
      };
    })()`);
    if (insp) {
      cratePicked = { x: px, y: py, ...insp };
      break;
    }
  }
  assert(cratePicked && cratePicked.road?.includes('μ=') && cratePicked.road?.includes('daN lash'), `Crate pick or road telemetry failed: ${JSON.stringify(cratePicked)}`);
  const inspectorClosed = await cdp.eval(`(async () => {
    document.querySelector('.inspector-close')?.click();
    await new Promise(r => setTimeout(r, 150));
    return !document.querySelector('.box-inspector');
  })()`);
  assert(inspectorClosed, 'Crate inspector close button failed');
  report.pass2_meso.crateSelection = { ...cratePicked, closedAfterClick: inspectorClosed };

  // 7. Rapid click stress during replay
  const raceStress = await cdp.eval(`(async () => {
    const cta = document.querySelector('.primary-cta');
    const miners = [...document.querySelectorAll('.miner-btn')];
    cta?.click();
    const waitDisabledStart = Date.now();
    while (!cta?.disabled && Date.now() - waitDisabledStart < 1200) {
      await new Promise(r => setTimeout(r, 25));
    }
    let allDisabledDuringClicks = true;
    for (let i = 0; i < 6; i++) {
      if (!cta?.disabled || !miners.every(m => m.disabled)) {
        allDisabledDuringClicks = false;
      }
      cta?.click();
      miners[i % miners.length]?.click();
      await new Promise(r => setTimeout(r, 15));
    }
    const t0 = Date.now();
    while (cta?.disabled && Date.now() - t0 < 10000) {
      await new Promise(r => setTimeout(r, 150));
    }
    await new Promise(r => setTimeout(r, 260));
    const reenabledAfter = !cta?.disabled && miners.every(m => !m.disabled);
    const finalActive = miners.find(m => m.getAttribute('aria-pressed') === 'true')?.querySelector('.miner-btn__name')?.textContent?.trim();
    return { allDisabledDuringClicks, reenabledAfter, finalActive };
  })()`);
  assert(raceStress.allDisabledDuringClicks && raceStress.reenabledAfter && raceStress.finalActive === 'Beam + LNS', `Rapid click stress failed: ${JSON.stringify(raceStress)}`);
  report.pass2_meso.rapidClickStress = raceStress;

  // 8. Copy command inside Proof Sheet
  const copyRes = await cdp.eval(`(async () => {
    document.querySelector('.rpc-proof-btn')?.click();
    await new Promise(r => setTimeout(r, 450));
    const btn = document.querySelector('.cli-copy-btn');
    const before = btn?.textContent?.trim();
    btn?.click();
    await new Promise(r => setTimeout(r, 250));
    const after = btn?.textContent?.trim();
    const fallbackVisible = !!document.querySelector('.copy-fallback__input');
    document.querySelector('dialog.proof-dialog:not(.erp-dialog) .proof-close-btn')?.click();
    await new Promise(r => setTimeout(r, 200));
    return { before, after, fallbackVisible };
  })()`);
  assert(copyRes.before === 'Copy' && (copyRes.after === 'Copied' || copyRes.fallbackVisible), 'Copy command failed');
  report.pass2_meso.copyCommand = copyRes;

  // =========================================================================
  // PASS 3: MICRO / ADVERSARIAL (Keyboard Enter/Tab/Escape on dialogs, XSS, Offline RPC, Multi-Viewport)
  // =========================================================================

  // 1. Keyboard Enter / Tab trap / Escape focus return on ERP/Plan dialog
  await cdp.eval(`(() => document.querySelector('.erp-plan-btn')?.focus())()`);
  await sleep(100);
  await cdp.key('Enter', 'Enter', 13);
  await sleep(450);
  const afterEnter = await cdp.eval(`(() => {
    const dialog = document.querySelector('dialog.erp-dialog');
    return {
      isOpen: dialog?.open ?? false,
      focusInsideDialog: dialog?.contains(document.activeElement) ?? false,
    };
  })()`);
  assert(afterEnter.isOpen && afterEnter.focusInsideDialog, 'Enter did not open ERP dialog with focus inside');

  const tabTrail = [];
  for (let i = 0; i < 5; i++) {
    await cdp.key('Tab', 'Tab', 9);
    await sleep(60);
    const step = await cdp.eval(`(() => {
      const dialog = document.querySelector('dialog.erp-dialog');
      return {
        inside: dialog?.contains(document.activeElement) ?? false,
        focusVisible: document.activeElement?.matches?.(':focus-visible') ?? false,
      };
    })()`);
    tabTrail.push(step);
    assert(step.inside, `Tab #${i + 1} escaped ERP modal dialog focus trap`);
  }

  await cdp.key('Escape', 'Escape', 27);
  await sleep(300);
  const afterEsc = await cdp.eval(`(() => ({
    isOpen: document.querySelector('dialog.erp-dialog')?.open ?? false,
    focusReturned: document.activeElement?.classList?.contains('erp-plan-btn') ?? false,
  }))()`);
  assert(!afterEsc.isOpen && afterEsc.focusReturned, `Escape focus return failed: ${JSON.stringify(afterEsc)}`);
  report.pass3_micro.keyboardDialog = { afterEnter, allTabsInside: tabTrail.every((t) => t.inside), anyFocusVisible: tabTrail.some((t) => t.focusVisible), afterEsc };

  // 2. Malformed URL + XSS payload
  await cdp.send('Page.navigate', {
    url: `http://127.0.0.1:${PORT}/?foo=%E0%A4%A#<img src=x onerror=alert(1)>`,
  });
  await sleep(400);
  await waitForAppReady(cdp);
  const malformedRes = await cdp.eval(`(() => ({
    canvas: !!document.querySelector('canvas'),
    injectedImgCount: document.querySelectorAll('img').length,
    overflowX: document.documentElement.scrollWidth > window.innerWidth,
  }))()`);
  assert(malformedRes.canvas && malformedRes.injectedImgCount === 0 && !malformedRes.overflowX, 'Malformed URL/XSS broke page');
  report.pass3_micro.malformedUrlXss = malformedRes;

  // 3. Offline / blocked RPC fallback
  expectBlockedRpc = true;
  await cdp.send('Network.setBlockedURLs', { urls: ['*opentensor.ai*'] });
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
  await sleep(400);
  await waitForAppReady(cdp);
  await sleep(750);
  const offlineRes = await cdp.eval(`(async () => {
    const rpcText = document.querySelector('.rpc-proof-btn__text')?.textContent?.trim();
    const isOfflineDot = document.querySelector('.rpc-dot')?.classList?.contains('rpc-dot--offline') ?? false;
    document.querySelector('.rpc-proof-btn')?.click();
    await new Promise(r => setTimeout(r, 700));
    const dialog = document.querySelector('dialog.proof-dialog:not(.erp-dialog)');
    const drawerHasOffline = dialog?.textContent?.includes('Offline snapshot') ?? false;
    const drawerRecomputed = dialog?.textContent?.includes('Recomputed 4/4') ?? false;
    dialog?.querySelector('.proof-close-btn')?.click();
    await new Promise(r => setTimeout(r, 200));
    return { rpcText, isOfflineDot, drawerHasOffline, drawerRecomputed };
  })()`);
  assert(
    offlineRes.rpcText === 'Offline snapshot' && offlineRes.isOfflineDot && offlineRes.drawerHasOffline && offlineRes.drawerRecomputed,
    `Offline RPC fallback failed: ${JSON.stringify(offlineRes)}`,
  );
  report.pass3_micro.offlineRpcFallback = offlineRes;

  // Unblock RPC & run multi-viewport audits (1440x900, 390x844, 360x800)
  await cdp.send('Network.setBlockedURLs', { urls: [] });
  expectBlockedRpc = false;
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
  await sleep(400);
  await waitForAppReady(cdp);
  await sleep(1100);

  const viewportAudits = {};
  const viewports = [
    { name: '1440x900', width: 1440, height: 900, dpr: 1, mobile: false, shot: null },
    { name: '390x844', width: 390, height: 844, dpr: 2, mobile: true, shot: 'preview-stage510-390.png' },
    { name: '360x800', width: 360, height: 800, dpr: 2, mobile: true, shot: 'preview-stage510-360.png' },
  ];

  for (const vp of viewports) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: vp.width,
      height: vp.height,
      deviceScaleFactor: vp.dpr,
      mobile: vp.mobile,
    });
    await sleep(1200);
    await cdp.eval(`(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); window.scrollTo(0, 0); })()`);
    await sleep(150);

    const audit = await cdp.eval(`(() => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const overflowX = document.documentElement.scrollWidth > vw;
      const interactive = [...document.querySelectorAll('button, input')].filter(el => {
        const r = el.getBoundingClientRect();
        const st = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
      });
      const clippedControlsX = [];
      for (const el of interactive) {
        const r = el.getBoundingClientRect();
        if (r.left < -1 || r.right > vw + 1) {
          clippedControlsX.push({
            cls: el.className,
            text: el.textContent?.trim()?.slice(0, 28),
            rect: { l: Math.round(r.left), r: Math.round(r.right) },
          });
        }
      }
      const docHeight = document.documentElement.scrollHeight;
      return {
        vw,
        vh,
        scrollWidth: document.documentElement.scrollWidth,
        docHeight,
        overflowX,
        visibleControlCount: interactive.length,
        clippedControlsX,
      };
    })()`);

    viewportAudits[vp.name] = audit;
    if (vp.shot) {
      report.screenshots.push(await cdp.screenshot(vp.shot));
    }
  }
  report.pass3_micro.viewports = viewportAudits;

  cdp.close();

  for (const [name, a] of Object.entries(viewportAudits)) {
    assert(!a.overflowX, `${name}: horizontal overflow (${a.scrollWidth} > ${a.vw})`);
    assert(a.clippedControlsX.length === 0, `${name}: horizontally clipped controls: ${JSON.stringify(a.clippedControlsX)}`);
  }
  assert(report.consoleErrors.length === 0, `Console errors: ${JSON.stringify(report.consoleErrors)}`);
  assert(report.pageErrors.length === 0, `Page errors: ${JSON.stringify(report.pageErrors)}`);
  assert(report.network.local4xx5xx.length === 0, `Local 4xx/5xx: ${JSON.stringify(report.network.local4xx5xx)}`);

  console.log(JSON.stringify({ status: 'ALL_3_TIERS_PASS', ...report }, null, 2));
} catch (err) {
  console.error(JSON.stringify({ status: 'FAILED', error: String(err), ...report }, null, 2));
  process.exitCode = 1;
} finally {
  chrome.kill();
  preview.kill();
  try {
    rmSync(TMP_PROFILE, { recursive: true, force: true });
  } catch {
    // ignore cleanup race
  }
  process.exit(process.exitCode ?? 0);
}
