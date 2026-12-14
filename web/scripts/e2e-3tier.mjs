import { spawn } from 'node:child_process';
import { writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = resolve(__dirname, '..');
const TMP_PROFILE = 'D:\\slave2-work\\tmp\\chrome-e2e-apple-profile';
const PORT = 4182;
const CDP_PORT = 9232;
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
        document.querySelector('.companion-card')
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
  throw new Error('Timed out waiting for PackTensor studio app & WebGL canvas to mount');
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
  // PASS 1: MACRO (Cold load 1440 -> Scenarios -> Replay -> Proof Sheet -> Reload)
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
    faviconHref: document.querySelector('link[rel="icon"]')?.getAttribute('href')?.slice(0, 32),
    overflowX: document.documentElement.scrollWidth > window.innerWidth,
  }))()`);
  assert(cold1440.canvas, 'WebGL canvas missing on cold load');
  assert(cold1440.bgColor === 'rgb(245, 245, 247)', `Expected #f5f5f7 studio canvas, got ${cold1440.bgColor}`);
  assert(cold1440.headline === '2 Trucks → 1 Truck', `Unexpected initial headline: ${cold1440.headline}`);
  assert(cold1440.minerCount === 4, `Expected 4 miner rows, got ${cold1440.minerCount}`);
  assert(cold1440.diagnosticsInitiallyCollapsed, 'Diagnostics tray should start collapsed');
  assert(cold1440.diagnosticsToggleText?.includes('6/6 Invariants Pass'), `Unexpected diagnostics toggle: ${cold1440.diagnosticsToggleText}`);
  assert(cold1440.faviconHref?.startsWith('data:image/svg+xml'), 'Favicon data URI missing');
  assert(!cold1440.overflowX, 'Horizontal overflow on 1440px cold load');
  report.pass1_macro.coldLoad = cold1440;

  // Capture 1440px main studio workspace screenshot
  report.screenshots.push(await cdp.screenshot('preview-apple-1440.png'));

  // Scenario switching (all 3 scenarios)
  const scenarioReceipts = [];
  for (const label of ['40ft Freight', 'Mixed E-Commerce', 'Insulated Pharma', '40ft Freight']) {
    const rec = await cdp.eval(`(async () => {
      const btn = [...document.querySelectorAll('.scenario-tab')].find(b => b.textContent.trim() === ${JSON.stringify(label)});
      btn?.click();
      await new Promise(r => setTimeout(r, 320));
      return {
        label: ${JSON.stringify(label)},
        pressed: btn?.getAttribute('aria-pressed'),
        sub: document.querySelector('.inspector-card__sub')?.textContent?.trim(),
        pipSub: document.querySelector('.pip-caption__sub')?.textContent?.trim(),
      };
    })()`);
    assert(rec.pressed === 'true', `Scenario ${label} did not activate`);
    scenarioReceipts.push(rec);
  }
  assert(
    scenarioReceipts[0].sub !== scenarioReceipts[1].sub &&
      scenarioReceipts[1].sub !== scenarioReceipts[2].sub,
    'Scenarios did not switch distinct container specs',
  );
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

  // Proof Sheet open, screenshot, audit, and close
  const drawerOpen = await cdp.eval(`(async () => {
    document.querySelector('.rpc-proof-btn')?.click();
    await new Promise(r => setTimeout(r, 900));
    const dialog = document.querySelector('dialog.proof-dialog');
    return {
      isOpen: dialog?.open ?? false,
      title: dialog?.querySelector('#proof-drawer-title')?.textContent?.trim(),
      hasRecomputed4: dialog?.textContent?.includes('Recomputed 4/4') ?? false,
      hasSybilSvg: !!dialog?.querySelector('.sybil-chart'),
      hasPytest: dialog?.textContent?.includes('python -m pytest -q') ?? false,
      hasHonestNetuid: dialog?.textContent?.includes('No live NetUID linked yet') ?? false,
    };
  })()`);
  assert(drawerOpen.isOpen, 'Proof sheet failed to open');
  assert(drawerOpen.hasRecomputed4, 'SHA-256 recompute 4/4 missing');
  assert(drawerOpen.hasSybilSvg, 'Sybil SVG bar chart missing');
  assert(drawerOpen.hasPytest, 'Reproducible pytest CLI missing');
  assert(drawerOpen.hasHonestNetuid, 'Honest NetUID disclaimer missing');

  // Capture Verification Proof Sheet screenshot while open
  report.screenshots.push(await cdp.screenshot('preview-apple-proof.png'));

  const drawerClosed = await cdp.eval(`(async () => {
    document.querySelector('.proof-close-btn')?.click();
    await new Promise(r => setTimeout(r, 260));
    return !(document.querySelector('dialog.proof-dialog')?.open ?? false);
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
  // PASS 2: MESO (PiP jump, CoG reticle, X-Ray, Explode slider, Camera presets, 4 Cheaters + Screenshot, Crate pick, Rapid stress, Copy)
  // =========================================================================

  // 1. Bottom-left Companion Card: Baseline PiP jump + CoG reticle switch
  const companionRes = await cdp.eval(`(async () => {
    const pip = document.querySelector('.pip-trigger');
    pip?.click();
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
    // Jump back to Beam + LNS
    document.querySelector('.pip-trigger')?.click();
    await new Promise(r => setTimeout(r, 250));
    const headlineReturned = document.querySelector('.inspector-card__headline')?.textContent?.trim();
    return { headlineOnBaseline, hasCogSvg, cogReadout, headlineReturned };
  })()`);
  assert(companionRes.headlineOnBaseline === '2 Trucks Required', `PiP click did not jump to Baseline: ${JSON.stringify(companionRes)}`);
  assert(companionRes.hasCogSvg && companionRes.cogReadout?.includes('%'), 'CoG reticle mode failed');
  assert(companionRes.headlineReturned === '2 Trucks → 1 Truck', 'PiP return click failed');
  report.pass2_meso.companionCard = companionRes;

  // 2. X-Ray toggle & Explode inline slider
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
  assert(cadRes.xrayOn === 'true' && cadRes.autoCogOnXray && cadRes.xrayOff === 'false', `X-Ray toggle failed: ${JSON.stringify(cadRes)}`);
  assert(cadRes.mid === '60%' && cadRes.popoverClosed, `Explode slider failed: ${JSON.stringify(cadRes)}`);
  report.pass2_meso.xrayAndExplode = cadRes;

  // 3. Camera presets (ISO / Side / Top / Dock)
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

  // 4. Adversarial Cheater + X-Ray Physics Inspector screenshot + all 4 attack vectors + 6/6 Invariants disclosure
  const cheaterSetup = await cdp.eval(`(async () => {
    const cheatBtn = [...document.querySelectorAll('.miner-btn')].find(b => b.textContent.includes('Adversarial Cheater'));
    cheatBtn?.click();
    await new Promise(r => setTimeout(r, 850));
    return {
      headline: document.querySelector('.inspector-card__headline')?.textContent?.trim(),
      autoSku: document.querySelector('.box-inspector__sku')?.textContent?.trim(),
      hasOverloadBar: !!document.querySelector('.load-bar-fill--danger'),
      hasCogReticle: !!document.querySelector('.cog-svg'),
    };
  })()`);
  assert(cheaterSetup.headline === 'Disqualified', 'Cheater did not disqualify');
  assert(cheaterSetup.autoSku && cheaterSetup.hasOverloadBar, `Cheater auto crate telemetry missing: ${JSON.stringify(cheaterSetup)}`);
  assert(cheaterSetup.hasCogReticle, 'CoG reticle did not auto-show in Cheater mode');

  // Capture Cheater X-Ray Physics Inspector screenshot!
  report.screenshots.push(await cdp.screenshot('preview-apple-cheater.png'));

  const cheaterVectors = await cdp.eval(`(async () => {
    const diagToggle = document.querySelector('.diagnostics-toggle');
    diagToggle?.click();
    await new Promise(r => setTimeout(r, 150));
    const pills = [...document.querySelectorAll('.attack-pill')];
    const vectors = [];
    for (const p of pills) {
      p.click();
      await new Promise(r => setTimeout(r, 220));
      vectors.push({
        label: p.textContent.trim(),
        pressed: p.getAttribute('aria-pressed'),
        failedCount: document.querySelectorAll('#verifier-diagnostics-tray .inv-row--fail').length,
        summary: document.querySelector('.attack-summary')?.textContent?.trim(),
      });
    }
    diagToggle?.click();
    await new Promise(r => setTimeout(r, 150));
    const collapsed = !document.querySelector('#verifier-diagnostics-tray');
    const winnerBtn = [...document.querySelectorAll('.miner-btn')].find(b => b.textContent.includes('Beam + LNS'));
    winnerBtn?.click();
    await new Promise(r => setTimeout(r, 500));
    return { vectors, collapsed };
  })()`);
  assert(cheaterVectors.vectors.length === 4 && cheaterVectors.collapsed, 'Cheater vectors / disclosure failed');
  for (const v of cheaterVectors.vectors) {
    assert(v.pressed === 'true' && v.failedCount >= 1, `Attack ${v.label} failed check`);
  }
  report.pass2_meso.cheaterVectors = { ...cheaterSetup, ...cheaterVectors };

  // 5. Interactive crate click on 3D canvas + close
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
      };
    })()`);
    if (insp) {
      cratePicked = { x: px, y: py, ...insp };
      break;
    }
  }
  assert(cratePicked, 'Failed to pick an interactive 3D crate on canvas');
  const inspectorClosed = await cdp.eval(`(async () => {
    document.querySelector('.inspector-close')?.click();
    await new Promise(r => setTimeout(r, 150));
    return !document.querySelector('.box-inspector');
  })()`);
  assert(inspectorClosed, 'Crate inspector close button failed');
  report.pass2_meso.crateSelection = { ...cratePicked, closedAfterClick: inspectorClosed };

  // 6. Rapid click stress during replay
  const raceStress = await cdp.eval(`(async () => {
    const cta = document.querySelector('.primary-cta');
    const miners = [...document.querySelectorAll('.miner-btn')];
    cta?.click();
    await new Promise(r => setTimeout(r, 100));
    let allDisabledDuringClicks = true;
    for (let i = 0; i < 6; i++) {
      if (!cta?.disabled || !miners.every(m => m.disabled)) {
        allDisabledDuringClicks = false;
      }
      cta?.click();
      miners[i % miners.length]?.click();
      await new Promise(r => setTimeout(r, 50));
    }
    const t0 = Date.now();
    while (cta?.disabled && Date.now() - t0 < 10000) {
      await new Promise(r => setTimeout(r, 150));
    }
    await new Promise(r => setTimeout(r, 200));
    const reenabledAfter = !cta?.disabled && miners.every(m => !m.disabled);
    const finalActive = miners.find(m => m.getAttribute('aria-pressed') === 'true')?.querySelector('.miner-btn__name')?.textContent?.trim();
    return { allDisabledDuringClicks, reenabledAfter, finalActive };
  })()`);
  assert(raceStress.allDisabledDuringClicks && raceStress.reenabledAfter && raceStress.finalActive === 'Beam + LNS', `Rapid click stress failed: ${JSON.stringify(raceStress)}`);
  report.pass2_meso.rapidClickStress = raceStress;

  // 7. Copy command inside Proof Sheet
  const copyRes = await cdp.eval(`(async () => {
    document.querySelector('.rpc-proof-btn')?.click();
    await new Promise(r => setTimeout(r, 450));
    const btn = document.querySelector('.cli-copy-btn');
    const before = btn?.textContent?.trim();
    btn?.click();
    await new Promise(r => setTimeout(r, 250));
    const after = btn?.textContent?.trim();
    const fallbackVisible = !!document.querySelector('.copy-fallback__input');
    document.querySelector('.proof-close-btn')?.click();
    await new Promise(r => setTimeout(r, 200));
    return { before, after, fallbackVisible };
  })()`);
  assert(copyRes.before === 'Copy' && (copyRes.after === 'Copied' || copyRes.fallbackVisible), `Copy command failed: ${JSON.stringify(copyRes)}`);
  report.pass2_meso.copyCommand = copyRes;

  // =========================================================================
  // PASS 3: MICRO / ADVERSARIAL (Keyboard Tab/Enter/Escape, Malformed URL/XSS, Offline RPC, Multi-Viewport Geometry)
  // =========================================================================

  // 1. Keyboard Enter / Tab trap / Escape focus return
  await cdp.eval(`(() => document.querySelector('.rpc-proof-btn')?.focus())()`);
  await sleep(100);
  await cdp.key('Enter', 'Enter', 13);
  await sleep(450);
  const afterEnter = await cdp.eval(`(() => {
    const dialog = document.querySelector('dialog.proof-dialog');
    return {
      isOpen: dialog?.open ?? false,
      focusInsideDialog: dialog?.contains(document.activeElement) ?? false,
    };
  })()`);
  assert(afterEnter.isOpen && afterEnter.focusInsideDialog, 'Enter did not open dialog with focus inside');

  const tabTrail = [];
  for (let i = 0; i < 5; i++) {
    await cdp.key('Tab', 'Tab', 9);
    await sleep(60);
    const step = await cdp.eval(`(() => {
      const dialog = document.querySelector('dialog.proof-dialog');
      return {
        inside: dialog?.contains(document.activeElement) ?? false,
        focusVisible: document.activeElement?.matches?.(':focus-visible') ?? false,
      };
    })()`);
    tabTrail.push(step);
    assert(step.inside, `Tab #${i + 1} escaped modal dialog focus trap`);
  }

  await cdp.key('Escape', 'Escape', 27);
  await sleep(300);
  const afterEsc = await cdp.eval(`(() => ({
    isOpen: document.querySelector('dialog.proof-dialog')?.open ?? false,
    focusReturned: document.activeElement?.classList?.contains('rpc-proof-btn') ?? false,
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
    { name: '390x844', width: 390, height: 844, dpr: 2, mobile: true, shot: 'preview-apple-390.png' },
    { name: '360x800', width: 360, height: 800, dpr: 2, mobile: true, shot: 'preview-apple-360.png' },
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
