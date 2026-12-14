import { spawn } from 'node:child_process';
import { writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = resolve(__dirname, '..');
const TMP_PROFILE = 'D:\\slave2-work\\tmp\\chrome-e2e-3tier-profile';
const PORT = 4180;
const CDP_PORT = 9230;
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
        document.querySelector('.truck-badge')
      ))()`);
      if (ready) {
        await sleep(600);
        return;
      }
    } catch {
      // page navigating/reloading
    }
    await sleep(250);
  }
  throw new Error('Timed out waiting for PackTensor app & WebGL canvas to mount');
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
  // PASS 1: MACRO (Cold load -> 3 scenarios -> Replay -> Winner -> Drawer -> Reload)
  // =========================================================================
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });

  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
  await waitForAppReady(cdp);
  await sleep(1000);

  const cold1440 = await cdp.eval(`(() => ({
    title: document.title,
    canvas: !!document.querySelector('canvas'),
    badge: document.querySelector('.truck-badge')?.textContent?.trim(),
    cta: document.querySelector('.dispatch-cta__row')?.textContent?.trim(),
    minerCount: document.querySelectorAll('.miner-btn').length,
    diagnosticsToggleText: document.querySelector('.diagnostics-toggle__main')?.textContent?.trim(),
    diagnosticsInitiallyCollapsed: !document.querySelector('#verifier-diagnostics-tray'),
    faviconHref: document.querySelector('link[rel="icon"]')?.getAttribute('href')?.slice(0, 32),
    overflowX: document.documentElement.scrollWidth > window.innerWidth,
  }))()`);
  assert(cold1440.canvas, 'WebGL canvas missing on cold load');
  assert(cold1440.minerCount === 4, `Expected 4 miner buttons, got ${cold1440.minerCount}`);
  assert(cold1440.diagnosticsInitiallyCollapsed, 'Diagnostics tray should start collapsed so 3D arena dominates');
  assert(cold1440.diagnosticsToggleText?.includes('6/6 Invariants Pass'), `Unexpected diagnostics toggle: ${cold1440.diagnosticsToggleText}`);
  assert(cold1440.faviconHref?.startsWith('data:image/svg+xml'), 'Favicon data URI missing');
  assert(!cold1440.overflowX, 'Horizontal overflow on 1440px cold load');
  report.pass1_macro.coldLoad = cold1440;

  // Capture 1440px production preview screenshot
  report.screenshots.push(await cdp.screenshot('preview-e2e-1440.png'));

  // Scenario switching (all 3 scenarios)
  const scenarioReceipts = [];
  for (const label of ['40ft Freight', 'Mixed E-Commerce', 'Insulated Pharma', '40ft Freight']) {
    const rec = await cdp.eval(`(async () => {
      const btn = [...document.querySelectorAll('.scenario-pill')].find(b => b.textContent.trim() === ${JSON.stringify(label)});
      btn?.click();
      await new Promise(r => setTimeout(r, 250));
      return {
        label: ${JSON.stringify(label)},
        pressed: btn?.getAttribute('aria-pressed'),
        manifest: document.querySelector('.route-caption__meta')?.textContent?.trim(),
        packedText: document.querySelector('.route-caption__item')?.textContent?.trim(),
        container: document.querySelector('.scope-line__left')?.textContent?.trim()?.slice(0, 48),
      };
    })()`);
    assert(rec.pressed === 'true', `Scenario ${label} did not activate`);
    scenarioReceipts.push(rec);
  }
  assert(
    scenarioReceipts[0].manifest !== scenarioReceipts[1].manifest &&
      scenarioReceipts[1].manifest !== scenarioReceipts[2].manifest,
    'Scenarios did not switch distinct manifests',
  );
  report.pass1_macro.scenarios = scenarioReceipts;

  // Replay 4 Local Solutions -> Winner inspection
  const replayRes = await cdp.eval(`(async () => {
    const cta = document.querySelector('.dispatch-cta');
    cta?.click();
    await new Promise(r => setTimeout(r, 200));
    const midCta = document.querySelector('.dispatch-cta__row')?.textContent?.trim();
    const midDisabled = cta?.disabled === true;
    const t0 = Date.now();
    while (cta?.disabled && Date.now() - t0 < 10000) {
      await new Promise(r => setTimeout(r, 150));
    }
    await new Promise(r => setTimeout(r, 200));
    const endCta = document.querySelector('.dispatch-cta__row')?.textContent?.trim();
    const winnerPressed = [...document.querySelectorAll('.miner-btn')]
      .find(b => b.textContent.includes('Beam + LNS'))?.getAttribute('aria-pressed');
    const badge = document.querySelector('.truck-badge')?.textContent?.trim();
    const seal = document.querySelector('.diagnostics-toggle__main')?.textContent?.trim();
    return { midCta, midDisabled, endCta, winnerPressed, badge, seal, waitedMs: Date.now() - t0 };
  })()`);
  report.pass1_macro.replayAndWinner = replayRes;
  assert(replayRes.midDisabled, 'CTA not disabled during replay');
  assert(replayRes.winnerPressed === 'true', `Winner Beam + LNS not selected after replay: ${JSON.stringify(replayRes)}`);
  assert(replayRes.badge === '2 → 1 Truck', `Unexpected winner badge: ${replayRes.badge}`);
  assert(replayRes.endCta === 'Reset to Baseline', `Unexpected post-replay CTA: ${replayRes.endCta}`);

  // Proof Drawer open & close
  const drawerMacro = await cdp.eval(`(async () => {
    const trigger = document.querySelector('.scope-proof-link');
    trigger?.click();
    await new Promise(r => setTimeout(r, 850));
    const dialog = document.querySelector('dialog.proof-dialog');
    const openState = {
      isOpen: dialog?.open ?? false,
      title: dialog?.querySelector('#proof-drawer-title')?.textContent?.trim(),
      hasRecomputed4: dialog?.textContent?.includes('Recomputed 4/4') ?? false,
      hasSybil: dialog?.textContent?.includes('Sybil 1→100 Cluster Invariant') ?? false,
      hasPytest: dialog?.textContent?.includes('python -m pytest -q') ?? false,
    };
    dialog?.querySelector('.proof-close-btn')?.click();
    await new Promise(r => setTimeout(r, 250));
    return { openState, closedAfterClick: !(dialog?.open ?? false) };
  })()`);
  assert(drawerMacro.openState.isOpen, 'Proof drawer failed to open');
  assert(drawerMacro.openState.hasRecomputed4, 'SHA-256 recompute 4/4 missing');
  assert(drawerMacro.openState.hasSybil, 'Sybil 1->100 invariant missing');
  assert(drawerMacro.closedAfterClick, 'Proof drawer failed to close');
  report.pass1_macro.proofDrawer = drawerMacro;

  // Reload stability
  await cdp.send('Page.reload', { ignoreCache: true });
  await sleep(400);
  await waitForAppReady(cdp);
  const afterReload = await cdp.eval(`(() => ({
    canvas: !!document.querySelector('canvas'),
    badge: document.querySelector('.truck-badge')?.textContent?.trim(),
    baselinePressed: [...document.querySelectorAll('.miner-btn')]
      .find(b => b.textContent.includes('Baseline FFD'))?.getAttribute('aria-pressed'),
  }))()`);
  report.pass1_macro.reload = afterReload;
  assert(afterReload.canvas && afterReload.baselinePressed === 'true', `Reload did not restore clean baseline: ${JSON.stringify(afterReload)}`);

  // =========================================================================
  // PASS 2: MESO (X-Ray, Explode slider, Camera presets, 4 Cheaters, Crate pick, Rapid click stress, Copy)
  // =========================================================================

  // 1. X-Ray Support-DAG toggle
  const xrayRes = await cdp.eval(`(async () => {
    const btn = document.querySelector('.cad-toggle');
    const before = btn?.getAttribute('aria-pressed');
    btn?.click();
    await new Promise(r => setTimeout(r, 150));
    const on = btn?.getAttribute('aria-pressed');
    const onText = btn?.querySelector('.cad-toggle__state')?.textContent?.trim();
    btn?.click();
    await new Promise(r => setTimeout(r, 150));
    const off = btn?.getAttribute('aria-pressed');
    return { before, on, onText, off };
  })()`);
  assert(xrayRes.before === 'false' && xrayRes.on === 'true' && xrayRes.onText === 'On' && xrayRes.off === 'false', 'X-Ray toggle failed');
  report.pass2_meso.xrayToggle = xrayRes;

  // 2. Explode Layers slider
  const explodeRes = await cdp.eval(`(async () => {
    const slider = document.querySelector('#explode-slider');
    const setVal = (v) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(slider, String(v));
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      slider.dispatchEvent(new Event('change', { bubbles: true }));
    };
    setVal(65);
    await new Promise(r => setTimeout(r, 150));
    const mid = document.querySelector('.slider-header .mono')?.textContent?.trim();
    setVal(100);
    await new Promise(r => setTimeout(r, 150));
    const max = document.querySelector('.slider-header .mono')?.textContent?.trim();
    setVal(0);
    await new Promise(r => setTimeout(r, 150));
    const reset = document.querySelector('.slider-header .mono')?.textContent?.trim();
    return { mid, max, reset };
  })()`);
  assert(explodeRes.mid === '65%' && explodeRes.max === '100%' && explodeRes.reset === '0%', 'Explode slider failed');
  report.pass2_meso.explodeSlider = explodeRes;

  // 3. Camera presets (ISO / SIDE / TOP / DOCK)
  const camRes = [];
  for (const preset of ['SIDE', 'TOP', 'DOCK', 'ISO']) {
    const r = await cdp.eval(`(async () => {
      const btns = [...document.querySelectorAll('.cam-btn')];
      const target = btns.find(b => b.textContent.trim() === ${JSON.stringify(preset)});
      target?.click();
      await new Promise(r => setTimeout(r, 180));
      const active = btns.filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.textContent.trim());
      return { clicked: ${JSON.stringify(preset)}, active };
    })()`);
    assert(r.active.length === 1 && r.active[0] === preset, `Camera preset ${preset} failed`);
    camRes.push(r);
  }
  report.pass2_meso.cameraPresets = camRes;

  // 4. Expandable Diagnostics Tray + All 4 Cheater vectors (Crush / Overlap 1mm / Float 0% / Clone Hash)
  const cheaterRes = await cdp.eval(`(async () => {
    const diagToggle = document.querySelector('.diagnostics-toggle');
    diagToggle?.click();
    await new Promise(r => setTimeout(r, 150));
    const baselineInvCount = document.querySelectorAll('#verifier-diagnostics-tray .inv-chip--pass').length;
    const cheatBtn = [...document.querySelectorAll('.miner-btn')].find(b => b.textContent.includes('Adversarial Cheater'));
    cheatBtn?.click();
    await new Promise(r => setTimeout(r, 250));
    const pills = [...document.querySelectorAll('.attack-pill')];
    const results = [];
    for (const p of pills) {
      p.click();
      await new Promise(r => setTimeout(r, 220));
      results.push({
        label: p.textContent.trim(),
        pressed: p.getAttribute('aria-pressed'),
        badge: document.querySelector('.truck-badge')?.textContent?.trim(),
        failedChips: [...document.querySelectorAll('#verifier-diagnostics-tray .inv-chip--fail')].map(c => c.textContent.trim()),
        summary: cheatBtn?.querySelector('.miner-btn__sub')?.textContent?.trim(),
      });
    }
    // Collapse diagnostics tray & return to Baseline FFD
    diagToggle?.click();
    await new Promise(r => setTimeout(r, 150));
    const collapsedAfter = !document.querySelector('#verifier-diagnostics-tray');
    const baseBtn = [...document.querySelectorAll('.miner-btn')].find(b => b.textContent.includes('Baseline FFD'));
    baseBtn?.click();
    await new Promise(r => setTimeout(r, 250));
    return { baselineInvCount, collapsedAfter, vectors: results };
  })()`);
  assert(cheaterRes.baselineInvCount === 6, `Expected 6 passing invariants on expand, got ${cheaterRes.baselineInvCount}`);
  assert(cheaterRes.collapsedAfter, 'Diagnostics tray did not collapse cleanly');
  assert(cheaterRes.vectors.length === 4, `Expected 4 cheater attack pills, got ${cheaterRes.vectors.length}`);
  for (const item of cheaterRes.vectors) {
    assert(item.pressed === 'true' && item.badge === 'Disqualified', `Attack ${item.label} not disqualified`);
    assert(item.failedChips.length >= 1, `Attack ${item.label} showed 0 failed invariant chips`);
  }
  report.pass2_meso.cheaterVectors = cheaterRes;

  // 5. Interactive crate selection on 3D WebGL canvas (probe container region until box-inspector opens)
  await sleep(600);
  let cratePicked = null;
  const probePoints = [
    [660, 440],
    [720, 460],
    [600, 450],
    [780, 480],
    [540, 430],
    [850, 500],
    [1020, 540],
  ];
  for (const [px, py] of probePoints) {
    await cdp.clickAt(px, py);
    await sleep(180);
    const insp = await cdp.eval(`(() => {
      const el = document.querySelector('.box-inspector');
      if (!el) return null;
      return {
        sku: el.querySelector('.box-inspector__sku')?.textContent?.trim(),
        name: el.querySelector('.box-inspector__name')?.textContent?.trim(),
        hasCloseBtn: !!el.querySelector('.inspector-close'),
      };
    })()`);
    if (insp && insp.hasCloseBtn) {
      cratePicked = { x: px, y: py, ...insp };
      break;
    }
  }
  assert(cratePicked, 'Failed to select an interactive 3D crate on canvas');
  const inspectorClosed = await cdp.eval(`(async () => {
    document.querySelector('.inspector-close')?.click();
    await new Promise(r => setTimeout(r, 150));
    return !document.querySelector('.box-inspector');
  })()`);
  assert(inspectorClosed, 'Crate inspector close button failed');
  report.pass2_meso.crateSelection = { ...cratePicked, closedAfterClick: inspectorClosed };

  // 6. Rapid click stress during replay verifying real disabled protection
  const raceStress = await cdp.eval(`(async () => {
    const cta = document.querySelector('.dispatch-cta');
    const miners = [...document.querySelectorAll('.miner-btn')];
    cta?.click();
    await new Promise(r => setTimeout(r, 100));
    let clicksAttempted = 0;
    let allDisabledDuringClicks = true;
    for (let i = 0; i < 6; i++) {
      if (!cta?.disabled || !miners.every(m => m.disabled)) {
        allDisabledDuringClicks = false;
      }
      cta?.click();
      miners[i % miners.length]?.click();
      clicksAttempted++;
      await new Promise(r => setTimeout(r, 50));
    }
    const t0 = Date.now();
    while (cta?.disabled && Date.now() - t0 < 10000) {
      await new Promise(r => setTimeout(r, 150));
    }
    await new Promise(r => setTimeout(r, 200));
    const reenabledAfter = !cta?.disabled && miners.every(m => !m.disabled);
    const finalActive = miners.find(m => m.getAttribute('aria-pressed') === 'true')?.querySelector('.miner-btn__name')?.textContent?.trim();
    return { clicksAttempted, allDisabledDuringClicks, reenabledAfter, finalActive, waitedMs: Date.now() - t0 };
  })()`);
  report.pass2_meso.rapidClickStress = raceStress;
  assert(raceStress.allDisabledDuringClicks, 'Buttons were not disabled during rapid click stress');
  assert(raceStress.reenabledAfter, 'Buttons did not re-enable after replay');
  assert(raceStress.finalActive === 'Beam + LNS', `Race corrupted final winner: ${raceStress.finalActive}`);

  // 7. Copy-command button state inside Proof Drawer
  const copyRes = await cdp.eval(`(async () => {
    document.querySelector('.scope-proof-link')?.click();
    await new Promise(r => setTimeout(r, 500));
    const btn = document.querySelector('.cli-copy-btn');
    const before = btn?.textContent?.trim();
    btn?.click();
    await new Promise(r => setTimeout(r, 250));
    const after = btn?.textContent?.trim();
    const fallbackVisible = !!document.querySelector('.copy-fallback__input');
    const fallbackVal = document.querySelector('.copy-fallback__input')?.value ?? null;
    document.querySelector('.proof-close-btn')?.click();
    await new Promise(r => setTimeout(r, 200));
    return { before, after, fallbackVisible, fallbackVal };
  })()`);
  assert(
    copyRes.before === 'Copy' && (copyRes.after === 'Copied' || copyRes.fallbackVisible),
    `Copy button did not enter Copied or fallback state: ${JSON.stringify(copyRes)}`,
  );
  report.pass2_meso.copyCommand = copyRes;

  // =========================================================================
  // PASS 3: MICRO / ADVERSARIAL
  // =========================================================================

  // 1. Keyboard Tab / Enter / Escape dialog focus trap & return
  await cdp.eval(`(() => {
    const btn = document.querySelector('.rpc-pulse--btn');
    btn?.focus();
  })()`);
  await sleep(100);
  await cdp.key('Enter', 'Enter', 13);
  await sleep(500);
  const afterEnter = await cdp.eval(`(() => {
    const dialog = document.querySelector('dialog.proof-dialog');
    return {
      isOpen: dialog?.open ?? false,
      activeTag: document.activeElement?.tagName,
      activeClass: document.activeElement?.className,
      focusInsideDialog: dialog?.contains(document.activeElement) ?? false,
    };
  })()`);
  assert(afterEnter.isOpen && afterEnter.focusInsideDialog, 'Enter did not open dialog with focus inside');

  // Press Tab 5 times and verify focus remains trapped inside modal <dialog>
  const tabTrail = [];
  for (let i = 0; i < 5; i++) {
    await cdp.key('Tab', 'Tab', 9);
    await sleep(60);
    const step = await cdp.eval(`(() => {
      const dialog = document.querySelector('dialog.proof-dialog');
      return {
        inside: dialog?.contains(document.activeElement) ?? false,
        focusVisible: document.activeElement?.matches?.(':focus-visible') ?? false,
        className: document.activeElement?.className ?? '',
      };
    })()`);
    tabTrail.push(step);
    assert(step.inside, `Tab #${i + 1} escaped modal dialog focus trap`);
  }

  // Press Escape -> closes dialog & returns focus to trigger
  await cdp.key('Escape', 'Escape', 27);
  await sleep(300);
  const afterEsc = await cdp.eval(`(() => ({
    isOpen: document.querySelector('dialog.proof-dialog')?.open ?? false,
    focusReturnedToRpcBtn: document.activeElement?.classList?.contains('rpc-pulse--btn') ?? false,
  }))()`);
  assert(!afterEsc.isOpen && afterEsc.focusReturnedToRpcBtn, `Escape focus return failed: ${JSON.stringify(afterEsc)}`);
  report.pass3_micro.keyboardDialog = { afterEnter, tabCount: tabTrail.length, allTabsInside: tabTrail.every((t) => t.inside), anyFocusVisible: tabTrail.some((t) => t.focusVisible), afterEsc };

  // 2. Malformed hash/query URL + XSS payload
  await cdp.send('Page.navigate', {
    url: `http://127.0.0.1:${PORT}/?foo=%E0%A4%A#<img src=x onerror=alert(1)>`,
  });
  await sleep(400);
  await waitForAppReady(cdp);
  const malformedRes = await cdp.eval(`(() => ({
    href: window.location.href,
    canvas: !!document.querySelector('canvas'),
    injectedImgCount: document.querySelectorAll('img').length,
    badge: document.querySelector('.truck-badge')?.textContent?.trim(),
    overflowX: document.documentElement.scrollWidth > window.innerWidth,
  }))()`);
  assert(malformedRes.canvas && malformedRes.injectedImgCount === 0 && !malformedRes.overflowX, 'Malformed URL/XSS broke page');
  report.pass3_micro.malformedUrlXss = malformedRes;

  // 3. Offline / blocked RPC fallback behavior
  expectBlockedRpc = true;
  await cdp.send('Network.setBlockedURLs', { urls: ['*opentensor.ai*'] });
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
  await sleep(400);
  await waitForAppReady(cdp);
  await sleep(800);
  const offlineRes = await cdp.eval(`(async () => {
    const rpcText = document.querySelector('.rpc-pulse__text')?.textContent?.trim();
    const isOfflineDot = document.querySelector('.rpc-dot')?.classList?.contains('rpc-dot--offline') ?? false;
    document.querySelector('.rpc-pulse--btn')?.click();
    await new Promise(r => setTimeout(r, 700));
    const dialog = document.querySelector('dialog.proof-dialog');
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

  // Unblock RPC and navigate back to clean origin for multi-viewport geometric audits
  await cdp.send('Network.setBlockedURLs', { urls: [] });
  expectBlockedRpc = false;
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
  await sleep(400);
  await waitForAppReady(cdp);
  await sleep(1200);

  // 4. Bounding-box, truncation, & overflowX checks across 1440x900, 390x844, 360x800
  const viewportAudits = {};
  const viewports = [
    { name: '1440x900', width: 1440, height: 900, dpr: 1, mobile: false, shot: null },
    { name: '390x844', width: 390, height: 844, dpr: 2, mobile: true, shot: 'preview-e2e-390.png' },
    { name: '360x800', width: 360, height: 800, dpr: 2, mobile: true, shot: 'preview-e2e-360.png' },
  ];

  for (const vp of viewports) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: vp.width,
      height: vp.height,
      deviceScaleFactor: vp.dpr,
      mobile: vp.mobile,
    });
    await sleep(1600);
    await cdp.eval(`(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); })()`);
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
      const clippedControls = [];
      for (const el of interactive) {
        const r = el.getBoundingClientRect();
        if (r.left < -1 || r.right > vw + 1 || r.top < -1 || r.bottom > vh + 1) {
          clippedControls.push({
            cls: el.className,
            text: el.textContent?.trim()?.slice(0, 32),
            rect: { l: Math.round(r.left), r: Math.round(r.right), t: Math.round(r.top), b: Math.round(r.bottom) },
          });
        }
      }
      const heroTitle = document.querySelector('.hero-title');
      const heroTruncated = heroTitle ? heroTitle.scrollWidth > heroTitle.clientWidth + 1 : false;
      const rpcTextEl = document.querySelector('.rpc-pulse__text');
      const rpcTruncated = rpcTextEl ? rpcTextEl.scrollWidth > rpcTextEl.clientWidth + 1 : false;
      const scopeRight = document.querySelector('.scope-line__right');
      const scopeOverflow = scopeRight ? scopeRight.scrollWidth > scopeRight.clientWidth + 1 : false;
      const callout = document.querySelector('.scene-callout');
      const cRect = callout?.getBoundingClientRect();
      const calloutInBounds = cRect
        ? cRect.left >= 0 && cRect.right <= vw && cRect.top >= 0 && cRect.bottom <= vh
        : true;
      const topBarRect = document.querySelector('.top-bar')?.getBoundingClientRect();
      const telemetryRect = document.querySelector('.hero-telemetry')?.getBoundingClientRect();
      const headerOverlapsTelemetry =
        topBarRect && telemetryRect ? topBarRect.bottom > telemetryRect.top + 1 : false;

      return {
        vw,
        vh,
        scrollWidth: document.documentElement.scrollWidth,
        overflowX,
        visibleControlCount: interactive.length,
        clippedControls,
        heroText: heroTitle?.textContent?.trim(),
        heroTruncated,
        rpcText: rpcTextEl?.textContent?.trim(),
        rpcTruncated,
        scopeOverflow,
        calloutInBounds,
        headerOverlapsTelemetry,
      };
    })()`);

    viewportAudits[vp.name] = audit;
    if (vp.shot) {
      report.screenshots.push(await cdp.screenshot(vp.shot));
    }
  }
  report.pass3_micro.viewports = viewportAudits;

  cdp.close();

  // Final assertions on geometry & zero errors
  for (const [name, a] of Object.entries(viewportAudits)) {
    assert(!a.overflowX, `${name}: horizontal overflow (${a.scrollWidth} > ${a.vw})`);
    assert(a.clippedControls.length === 0, `${name}: clipped controls: ${JSON.stringify(a.clippedControls)}`);
    assert(!a.heroTruncated, `${name}: hero title truncated`);
    assert(!a.rpcTruncated, `${name}: RPC pill truncated (${a.rpcText})`);
    assert(!a.scopeOverflow, `${name}: scope footer overflow`);
    assert(a.calloutInBounds, `${name}: 3D scene callout clipped outside viewport`);
    assert(!a.headerOverlapsTelemetry, `${name}: header overlaps telemetry strip`);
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
}
