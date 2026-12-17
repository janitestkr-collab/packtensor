import { spawn } from 'node:child_process';
import { writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = resolve(__dirname, '..');
const TMP_PROFILE = 'D:\\slave2-work\\tmp\\chrome-e2e-stage514-profile';
const PORT = 4192;
const CDP_PORT = 9242;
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

  async drag(x1, y1, x2, y2, steps = 10) {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: x1,
      y: y1,
      button: 'none',
    });
    await sleep(40);
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: x1,
      y: y1,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await sleep(50);
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      await this.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: Math.round(x1 + (x2 - x1) * t),
        y: Math.round(y1 + (y2 - y1) * t),
        button: 'left',
        buttons: 1,
      });
      await sleep(22);
    }
    await sleep(40);
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: x2,
      y: y2,
      button: 'left',
      buttons: 0,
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
    driveSimInitiallyClosed: !document.querySelector('.drivesim-popover'),
    editPopoverInitiallyClosed: !document.querySelector('.edit-popover'),
    pipCaption: document.querySelector('.pip-caption__main')?.textContent?.trim(),
    dockButtons: [...document.querySelectorAll('.cad-toolbar .cad-pill-btn')].map(b => b.textContent?.trim()),
    erpBtnText: document.querySelector('.erp-plan-btn')?.textContent?.trim(),
    fuelHudText: document.querySelector('.fuel-hud')?.textContent?.trim() ?? '',
    fuelHudKmL: document.querySelector('.fuel-hud__kml')?.textContent?.trim() ?? '',
    fuelHudMpg: document.querySelector('.fuel-hud__mpg')?.textContent?.trim() ?? '',
    faviconHref: document.querySelector('link[rel="icon"]')?.getAttribute('href')?.slice(0, 32),
    overflowX: document.documentElement.scrollWidth > window.innerWidth,
  }))()`);
  assert(cold1440.canvas, 'WebGL canvas missing on cold load');
  assert(cold1440.bgColor === 'rgb(245, 245, 247)', `Expected #f5f5f7 studio canvas, got ${cold1440.bgColor}`);
  assert(cold1440.headline === '2 Trucks → 1 Truck', `Unexpected initial headline: ${cold1440.headline}`);
  assert(cold1440.minerCount === 4, `Expected 4 miner rows, got ${cold1440.minerCount}`);
  assert(cold1440.diagnosticsInitiallyCollapsed, 'Diagnostics tray should start collapsed');
  assert(cold1440.driveSimInitiallyClosed, 'Drive Sim popover should stay closed on cold load');
  assert(cold1440.editPopoverInitiallyClosed, 'Edit popover should stay closed on cold load');
  assert(
    JSON.stringify(cold1440.dockButtons) === JSON.stringify(['ISO', 'Top', 'X-Ray', 'Explode', 'Edit', 'Drive Sim', 'Compare']),
    `Streamlined Stage 5.14 dock buttons mismatch: ${JSON.stringify(cold1440.dockButtons)}`,
  );
  assert(cold1440.diagnosticsToggleText?.includes('10/10 Invariants Pass'), `Unexpected diagnostics toggle: ${cold1440.diagnosticsToggleText}`);
  assert(cold1440.erpBtnText === 'ERP / Plan', `Unexpected ERP button text: ${cold1440.erpBtnText}`);
  assert(
    cold1440.fuelHudKmL.includes('km/L') &&
      cold1440.fuelHudMpg.includes('MPG') &&
      cold1440.fuelHudText.includes('L/100km') &&
      cold1440.fuelHudText.includes('Empty') &&
      cold1440.fuelHudText.includes('L/1000km'),
    `Always-visible Main HUD fuel economy strip missing expected metrics: ${JSON.stringify(cold1440)}`,
  );
  assert(cold1440.faviconHref?.startsWith('data:image/svg+xml'), 'Favicon data URI missing');
  assert(!cold1440.overflowX, 'Horizontal overflow on 1440px cold load');
  report.pass1_macro.coldLoad = cold1440;

  // Capture 1440px Stage 5.14 calm static CAD studio workspace screenshot
  report.screenshots.push(await cdp.screenshot('preview-stage514-1440.png'));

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

  // Proof Sheet open, Stage 5.10-V Visual-First + collapsed <details> audit, screenshot, and close
  const drawerOpen = await cdp.eval(`(async () => {
    document.querySelector('.rpc-proof-btn')?.click();
    await new Promise(r => setTimeout(r, 900));
    const dialog = document.querySelector('dialog.proof-dialog:not(.erp-dialog)');
    const details = dialog?.querySelector('#proof-details-disclosure');
    const initiallyCollapsed = details ? !details.open : false;
    const aboveText = dialog?.textContent ?? '';

    // Test BED-BPP <-> wtpack1 dataset toggle in visual bar chart
    const dsBtns = [...(dialog?.querySelectorAll('.vd-mini-seg__btn') ?? [])];
    const wtBtn = dsBtns.find((b) => b.textContent?.trim() === 'wtpack1');
    const bedBtn = dsBtns.find((b) => b.textContent?.trim() === 'BED-BPP');
    const bedHas587 = aboveText.includes('58.7%') && aboveText.includes('63.8%') && aboveText.includes('-4 Pallets (38 → 34)');
    wtBtn?.click();
    await new Promise(r => setTimeout(r, 120));
    const wtText = dialog?.textContent ?? '';
    const wtHas782 = wtText.includes('69.5%') && wtText.includes('78.2%') && wtText.includes('-1 Container (11 → 10)');
    bedBtn?.click();
    await new Promise(r => setTimeout(r, 120));

    // Stage 5.12: Verify "Join as Miner (30s)" pill + 3-line Miner Quickstart CLI + 1-click Copy inside <details>
    const minerJoinBtn = dialog?.querySelector('.miner-join-pill');
    const hasMinerJoinPill = Boolean(minerJoinBtn && minerJoinBtn.textContent?.includes('Join as Miner (30s)'));
    minerJoinBtn?.click();
    await new Promise(r => setTimeout(r, 180));
    const expandedOpen = details?.open ?? false;
    const txt = dialog?.textContent ?? '';
    const minerCopyBtn = dialog?.querySelector('.miner-copy-btn');
    const minerCopyBefore = minerCopyBtn?.textContent?.trim();
    minerCopyBtn?.click();
    await new Promise(r => setTimeout(r, 200));
    const minerCopyAfter = minerCopyBtn?.textContent?.trim();
    const minerFallbackVisible = !!dialog?.querySelector('#miner-quickstart-section .copy-fallback__input');
    const auditChecks = {
      hasMinerJoinPill,
      hasMinerQuickstartLines:
        txt.includes('python examples/custom_miner_template.py --self-test') &&
        txt.includes('python examples/custom_miner_template.py --serve --port 8104') &&
        txt.includes('run_miner.ps1'),
      minerCopyOk: minerCopyBefore === 'Copy' && (minerCopyAfter === 'Copied' || minerFallbackVisible),
      hasRecomputed4: txt.includes('Recomputed 4/4'),
      hasPytest: txt.includes('python -m pytest -q'),
      has10LawEngine: txt.includes('10-Law Python Engine'),
      hasParity69: txt.includes('69+3+3 Python-TS Parity'),
      hasMedianMs: txt.includes(' ms Median'),
      hasSybilScope:
        txt.includes('Guarantee Scope (Coordinate-Independent Cargo-Attribute Family Grouping)') &&
        txt.includes('8 mm rel'),
      hasRealBenchmarksTable:
        txt.includes('BED-BPP First-Bin Fill') &&
        txt.includes('BED-BPP All-Bins Fill') &&
        txt.includes('38→36→34') &&
        txt.includes('OR-Library wtpack1') &&
        txt.includes('6ecc91d9') &&
        txt.includes('5113c10c') &&
        txt.includes('32-ECT') &&
        txt.includes('26,480 kg') &&
        txt.includes('non-guaranteed worst-case'),
    };
    // Collapse back to clean visual-first state for screenshot
    details?.querySelector('summary')?.click();
    await new Promise(r => setTimeout(r, 140));

    return {
      isOpen: dialog?.open ?? false,
      title: dialog?.querySelector('#proof-drawer-title')?.textContent?.trim(),
      hasShaVerified4: aboveText.includes('SHA-256 Verified 4/4'),
      kpiCount: dialog?.querySelectorAll('.proof-kpi-pill').length ?? 0,
      hasKpis:
        aboveText.includes('10-Law Suite') &&
        aboveText.includes('75/75 Parity') &&
        aboveText.includes(' ms'),
      benchBarsCount: dialog?.querySelectorAll('.bench-bar-item').length ?? 0,
      bedHas587,
      wtHas782,
      hasSybilSvg: !!dialog?.querySelector('.sybil-chart'),
      hasSybilScopeAboveFold: !!dialog?.querySelector('.sybil-scope-note'),
      hasHonestNetuid:
        aboveText.includes('NetUID 730 · test.finney') &&
        txt.includes('NetUID 730 (test.finney)') &&
        txt.includes('8,674,015') &&
        txt.includes('WeightsRevealed') &&
        txt.includes('0xff42b696'),
      attackChipCount: dialog?.querySelectorAll('.attack-chip-btn').length ?? 0,
      initiallyCollapsed,
      expandedOpen,
      ...auditChecks,
    };
  })()`);
  assert(drawerOpen.isOpen, 'Proof sheet failed to open');
  assert(drawerOpen.hasShaVerified4, 'SHA-256 Verified 4/4 badge missing');
  assert(drawerOpen.kpiCount === 3 && drawerOpen.hasKpis, `Proof KPI pills missing: ${JSON.stringify(drawerOpen)}`);
  assert(drawerOpen.benchBarsCount === 3 && drawerOpen.bedHas587 && drawerOpen.wtHas782, `Real warehouse bar chart failed: ${JSON.stringify(drawerOpen)}`);
  assert(drawerOpen.hasSybilSvg && drawerOpen.hasSybilScopeAboveFold, 'Sybil SVG bar chart or guarantee scope missing');
  assert(drawerOpen.attackChipCount === 6, `Expected 6 attack chips on 40ft Freight, got ${drawerOpen.attackChipCount}`);
  assert(drawerOpen.initiallyCollapsed && drawerOpen.expandedOpen, 'Proof <details> toggle failed');
  assert(
    drawerOpen.hasMinerJoinPill &&
      drawerOpen.hasMinerQuickstartLines &&
      drawerOpen.minerCopyOk &&
      drawerOpen.hasHonestNetuid &&
      drawerOpen.hasRecomputed4 &&
      drawerOpen.hasPytest &&
      drawerOpen.has10LawEngine &&
      drawerOpen.hasParity69 &&
      drawerOpen.hasMedianMs &&
      drawerOpen.hasSybilScope &&
      drawerOpen.hasRealBenchmarksTable,
    `Preserved audit & Stage 5.12 Miner Kit receipts inside Proof <details> missing: ${JSON.stringify(drawerOpen)}`,
  );

  // Capture crisp above-the-fold Visual-First Proof sheet screenshot (scrollTop = 0)
  await cdp.eval(`(() => {
    const body = document.querySelector('dialog.proof-dialog:not(.erp-dialog) .proof-sheet__body');
    if (body) body.scrollTop = 0;
  })()`);
  await sleep(220);
  report.screenshots.push(await cdp.screenshot('preview-stage510v-proof.png'));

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

  // 1. Companion Card + Stage 5.12 "2 Trucks vs 1 Truck" 3D Side-by-Side Compare Mode
  const companionRes = await cdp.eval(`(async () => {
    const compareBtn = [...document.querySelectorAll('.cad-pill-btn')].find(b => b.textContent?.includes('Compare'));
    const compareInitiallyOff = compareBtn?.getAttribute('aria-pressed') === 'false';
    // PiP card click activates 3D Compare mode
    document.querySelector('.pip-trigger')?.click();
    await new Promise(r => setTimeout(r, 750));
    const compareOnAfterPip = compareBtn?.getAttribute('aria-pressed') === 'true';
    const pipHiddenInCompare = !document.querySelector('.companion-card');
    const brakeBtn = [...document.querySelectorAll('.drivesim-pill-btn')].find(b => b.textContent?.includes('Brake -7%'));
    brakeBtn?.click();
    await new Promise(r => setTimeout(r, 850));
    const compareBrakeCallouts = [...document.querySelectorAll('.scene-callout')].map(el => el.textContent?.trim());
    return { compareInitiallyOff, compareOnAfterPip, pipHiddenInCompare, compareBrakeCallouts };
  })()`);
  assert(
    companionRes.compareInitiallyOff &&
      companionRes.compareOnAfterPip &&
      companionRes.pipHiddenInCompare &&
      companionRes.compareBrakeCallouts.some((c) => c?.includes('Baseline FFD · 2 Trucks')) &&
      companionRes.compareBrakeCallouts.some((c) => c?.includes('PackTensor · 1 Truck')),
    `3D Compare mode failed: ${JSON.stringify(companionRes)}`,
  );
  // Capture Stage 5.12 3D Side-by-Side Compare hero screenshot under Brake -7%!
  report.screenshots.push(await cdp.screenshot('preview-stage512-compare.png'));

  const companionExit = await cdp.eval(`(async () => {
    const cornerBtn = [...document.querySelectorAll('.drivesim-pill-btn')].find(b => b.textContent?.includes('Corner 0.5g'));
    cornerBtn?.click();
    await new Promise(r => setTimeout(r, 350));
    const compareCornerCallouts = [...document.querySelectorAll('.scene-callout')].map(el => el.textContent?.trim());
    const cruiseBtn = [...document.querySelectorAll('.drivesim-pill-btn')].find(b => b.textContent?.trim() === 'Cruise');
    cruiseBtn?.click();
    await new Promise(r => setTimeout(r, 180));
    // Exit Compare mode cleanly via bottom Compare pill
    const compareBtn = [...document.querySelectorAll('.cad-pill-btn')].find(b => b.textContent?.includes('Compare'));
    compareBtn?.click();
    await new Promise(r => setTimeout(r, 450));
    const compareOffAfterToggle = compareBtn?.getAttribute('aria-pressed') === 'false';
    const cogBtn = [...document.querySelectorAll('.companion-switch__btn')].find(b => b.textContent.trim() === 'CoG');
    cogBtn?.click();
    await new Promise(r => setTimeout(r, 150));
    const hasCogSvg = !!document.querySelector('.cog-svg');
    const cogReadout = document.querySelector('.cog-readout')?.textContent?.trim();
    const pipTab = [...document.querySelectorAll('.companion-switch__btn')].find(b => b.textContent.trim() === 'PiP');
    pipTab?.click();
    await new Promise(r => setTimeout(r, 150));
    const headlineReturned = document.querySelector('.inspector-card__headline')?.textContent?.trim();
    return { compareCornerCallouts, compareOffAfterToggle, hasCogSvg, cogReadout, headlineReturned };
  })()`);
  assert(
    companionExit.compareCornerCallouts.some((c) => c?.includes('Baseline FFD · 2 Trucks')) &&
      companionExit.compareOffAfterToggle &&
      companionExit.hasCogSvg &&
      companionExit.cogReadout?.includes('%') &&
      companionExit.headlineReturned === '2 Trucks → 1 Truck',
    `Compare exit & CoG reticle check failed: ${JSON.stringify(companionExit)}`,
  );
  report.pass2_meso.companionCard = { ...companionRes, ...companionExit };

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

  // 3. Camera presets (streamlined ISO | Top in Stage 5.14)
  const camRes = [];
  for (const preset of ['Top', 'ISO']) {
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

    // Switch to Tab 2: ERP Import & Freight + Stage 5.14 collapsed native <details> Raw EDI textarea
    dialog?.querySelector('#tab-erp-sandbox')?.click();
    await new Promise(r => setTimeout(r, 200));
    const rawEdiDetails = dialog?.querySelector('.erp-raw-details');
    const rawEdiInitiallyCollapsed = rawEdiDetails ? !rawEdiDetails.open : false;
    rawEdiDetails?.querySelector('summary')?.click();
    await new Promise(r => setTimeout(r, 120));
    const rawEdiOpenedWithTextarea = Boolean(rawEdiDetails?.open && rawEdiDetails?.querySelector('#erp-payload-editor'));
    rawEdiDetails?.querySelector('summary')?.click();
    await new Promise(r => setTimeout(r, 120));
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

    // Switch to Tab 3: Vehicle & Physics (Stage 5.10-V Visual-First)
    dialog?.querySelector('#tab-vehicle-drive')?.click();
    await new Promise(r => setTimeout(r, 260));
    const vdPanel = dialog?.querySelector('#panel-vehicle-drive');
    const getGvwText = () =>
      vdPanel?.querySelector('.vd-gvw-strip__metric')?.textContent?.trim() ?? '';

    const day100Gvw = getGvwText();
    const getGvwMpg = () => vdPanel?.querySelector('.co2-gvw-card__metric')?.textContent?.trim() ?? '';
    const day100Mpg = getGvwMpg();
    const miniBtns = [...(vdPanel?.querySelectorAll('.vd-mini-seg__btn') ?? [])];
    const sleeperBtn = miniBtns.find((b) => b.textContent?.trim() === 'Sleeper');
    const dayBtn = miniBtns.find((b) => b.textContent?.trim() === 'Day');
    const arrivalBtn = miniBtns.find((b) => b.textContent?.trim() === '10%');
    const fullBtn = miniBtns.find((b) => b.textContent?.trim() === 'Fuel 100%');

    sleeperBtn?.click();
    await new Promise(r => setTimeout(r, 180));
    const sleeper100Gvw = getGvwText();
    const sleeper100Mpg = getGvwMpg();

    arrivalBtn?.click();
    await new Promise(r => setTimeout(r, 180));
    const sleeper10Gvw = getGvwText();
    const sleeper10Mpg = getGvwMpg();

    // Restore Day Cab + 100% Fuel
    dayBtn?.click();
    fullBtn?.click();
    await new Promise(r => setTimeout(r, 180));

    // Stage 5.10-V checks: Inline SVG rig, 3 horizontal axle bars, 4-option Road Grade pill + live 3D tilt callouts
    const hasRigSvg = !!vdPanel?.querySelector('.rig-svg');
    const hasSlopeTriSvg = !!vdPanel?.querySelector('.slope-tri-svg');
    const axleTrioCount = vdPanel?.querySelectorAll('.axle-trio-item').length ?? 0;

    const gradeBtns = [...(vdPanel?.querySelectorAll('.vd-grade-seg__btn') ?? [])];
    const gradeReceipts = [];
    for (const gb of gradeBtns) {
      gb.click();
      await new Promise(r => setTimeout(r, 180));
      const chipText = vdPanel?.querySelector('.vd-grade-chip')?.textContent?.trim() ?? '';
      gradeReceipts.push({
        label: gb.textContent?.trim(),
        pressed: gb.getAttribute('aria-pressed'),
        hasTippingAdvisory: chipText.includes('Restraint Advisory'),
      });
    }
    // Select I-70 7% so live 3D container tilts -4.0 deg with P019 Inertial Shift Vector!
    const i70Btn = gradeBtns.find((b) => b.textContent?.includes('I-70 7%'));
    i70Btn?.click();
    await new Promise(r => setTimeout(r, 900));
    const live3dCallouts = [...document.querySelectorAll('.scene-callout')].map((el) =>
      el.textContent?.trim(),
    );

    // Editable EPA/GLEC CO2 & Diesel inputs (default 1000km/7MPG -> custom 500km/10MPG -> invalid 0 -> restore)
    const setNumInput = (el, val) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(el, String(val));
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const kmInput = vdPanel?.querySelector('#carbon-lane-km');
    const mpgInput = vdPanel?.querySelector('#carbon-mpg');
    const defaultCo2Has903 = (vdPanel?.textContent ?? '').includes('903.7 kg CO₂ saved');
    const co2BarCount = vdPanel?.querySelectorAll('.co2-bar-row').length ?? 0;
    setNumInput(kmInput, '500');
    setNumInput(mpgInput, '10');
    await new Promise(r => setTimeout(r, 120));
    const customCo2Has316 = (vdPanel?.textContent ?? '').includes('316.3 kg CO₂ saved');
    setNumInput(mpgInput, '0');
    await new Promise(r => setTimeout(r, 120));
    const invalidCo2ShowsAlert = !!vdPanel?.querySelector('.erp-error[role="alert"]');
    setNumInput(kmInput, '1000');
    setNumInput(mpgInput, '7');
    await new Promise(r => setTimeout(r, 150));

    // Law 10 quick preview trigger
    const law10Btn = vdPanel?.querySelector('.law10-preview-btn');
    law10Btn?.click();
    await new Promise(r => setTimeout(r, 120));
    const law10QuickPreviewOk = (vdPanel?.textContent ?? '').includes('hazmat_segregation_prohibited');
    law10Btn?.click();
    await new Promise(r => setTimeout(r, 100));

    // Expand collapsed native <details> to verify 100% preserved audit tables & caveats
    const vdDetails = vdPanel?.querySelector('#vehicle-details-disclosure');
    const vdDetailsInitiallyCollapsed = vdDetails ? !vdDetails.open : false;
    vdDetails?.querySelector('summary')?.click();
    await new Promise(r => setTimeout(r, 180));
    const bridgeRows = vdPanel?.querySelectorAll('table.compact-table tbody tr').length ?? 0;
    const vdText = vdPanel?.textContent ?? '';
    const preservedChecks = {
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
        vdText.includes('Law 10: 3PL Hazmat Policy') &&
        vdText.includes('hazmat_segregation_prohibited') &&
        vdText.includes('49 CFR §177.848(d)') &&
        vdText.includes('non-guaranteed worst-case'),
    };
    // Collapse back to clean visual-first view for screenshot
    vdDetails?.querySelector('summary')?.click();
    await new Promise(r => setTimeout(r, 160));

    const vehicleCheck = {
      hasRigSvg,
      hasSlopeTriSvg,
      axleTrioCount,
      co2BarCount,
      bridgeRows,
      day100Gvw,
      sleeper100Gvw,
      sleeper10Gvw,
      day100Mpg,
      sleeper100Mpg,
      sleeper10Mpg,
      gvwMpgNoteOk: (vdPanel?.querySelector('.co2-gvw-card__note')?.textContent ?? '').includes('Physics-adjusted from GVW'),
      gradeReceipts,
      live3dCallouts,
      defaultCo2Has903,
      customCo2Has316,
      invalidCo2ShowsAlert,
      law10QuickPreviewOk,
      vdDetailsInitiallyCollapsed,
      ...preservedChecks,
    };
    return {
      isOpen: dialog?.open ?? false,
      stepBadge,
      stepRows,
      exportBtns,
      rawEdiInitiallyCollapsed,
      rawEdiOpenedWithTextarea,
      sampleResults,
      freightNote,
      vehicleCheck,
    };
  })()`);
  assert(erpPlanTest.isOpen, 'ERP / Plan dialog failed to open');
  assert(erpPlanTest.rawEdiInitiallyCollapsed && erpPlanTest.rawEdiOpenedWithTextarea, `Raw EDI <details> collapse failed: ${JSON.stringify(erpPlanTest)}`);
  assert(erpPlanTest.stepBadge === 'Step 12/36' && erpPlanTest.stepRows === 36, `Forklift stepper failed: ${JSON.stringify(erpPlanTest)}`);
  assert(erpPlanTest.exportBtns.includes('Export CSV') && erpPlanTest.exportBtns.includes('Export JSON'), 'Export CSV/JSON buttons missing');
  assert(
    erpPlanTest.sampleResults.length === 3 &&
      erpPlanTest.sampleResults.every((s) => s.status?.startsWith('Parsed ') && s.parsedRows > 0),
    `ERP sample parsing failed: ${JSON.stringify(erpPlanTest.sampleResults)}`,
  );
  assert(erpPlanTest.freightNote, 'Illustrative-only freight label missing');
  assert(
    erpPlanTest.vehicleCheck.hasRigSvg &&
      erpPlanTest.vehicleCheck.hasSlopeTriSvg &&
      erpPlanTest.vehicleCheck.axleTrioCount === 3 &&
      erpPlanTest.vehicleCheck.co2BarCount === 2 &&
      erpPlanTest.vehicleCheck.bridgeRows === 10 &&
      erpPlanTest.vehicleCheck.day100Gvw !== erpPlanTest.vehicleCheck.sleeper100Gvw &&
      erpPlanTest.vehicleCheck.sleeper100Gvw !== erpPlanTest.vehicleCheck.sleeper10Gvw &&
      erpPlanTest.vehicleCheck.day100Mpg.includes('MPG') &&
      erpPlanTest.vehicleCheck.day100Mpg.includes('L/100km') &&
      erpPlanTest.vehicleCheck.day100Mpg !== erpPlanTest.vehicleCheck.sleeper100Mpg &&
      erpPlanTest.vehicleCheck.sleeper100Mpg !== erpPlanTest.vehicleCheck.sleeper10Mpg &&
      erpPlanTest.vehicleCheck.gvwMpgNoteOk &&
      erpPlanTest.vehicleCheck.gradeReceipts.length === 4 &&
      erpPlanTest.vehicleCheck.gradeReceipts[0].hasTippingAdvisory === false &&
      erpPlanTest.vehicleCheck.gradeReceipts[1].hasTippingAdvisory === true &&
      erpPlanTest.vehicleCheck.gradeReceipts[2].hasTippingAdvisory === true &&
      erpPlanTest.vehicleCheck.gradeReceipts[3].hasTippingAdvisory === true &&
      erpPlanTest.vehicleCheck.live3dCallouts.some((c) => c?.includes('7% Downhill Grade')) &&
      erpPlanTest.vehicleCheck.live3dCallouts.some((c) => c?.includes('Forward Shift')) &&
      erpPlanTest.vehicleCheck.defaultCo2Has903 &&
      erpPlanTest.vehicleCheck.customCo2Has316 &&
      erpPlanTest.vehicleCheck.invalidCo2ShowsAlert &&
      erpPlanTest.vehicleCheck.law10QuickPreviewOk &&
      erpPlanTest.vehicleCheck.vdDetailsInitiallyCollapsed &&
      erpPlanTest.vehicleCheck.hasOverloadReceipt &&
      erpPlanTest.vehicleCheck.hasBridgeFormula10 &&
      erpPlanTest.vehicleCheck.hasTire295 &&
      erpPlanTest.vehicleCheck.hasSuspensionCompare &&
      erpPlanTest.vehicleCheck.hasFloorAndLashing &&
      erpPlanTest.vehicleCheck.hasInertiaAndAero &&
      erpPlanTest.vehicleCheck.hasHonestCrosswindAdvisory &&
      erpPlanTest.vehicleCheck.hasCarbonModeledDisclaimer &&
      erpPlanTest.vehicleCheck.hasLaw10Hazmat,
    `Vehicle & Physics tab check failed: ${JSON.stringify(erpPlanTest.vehicleCheck)}`,
  );

  // Capture Stage 5.10-V Visual-First Vehicle & Physics sheet + 7% tilted 3D container screenshot!
  await cdp.eval(`(() => {
    const body = document.querySelector('dialog.erp-dialog .proof-sheet__body');
    if (body) body.scrollTop = 0;
  })()`);
  await sleep(450);
  report.screenshots.push(await cdp.screenshot('preview-stage510v-vehicle.png'));

  const erpClosed = await cdp.eval(`(async () => {
    document.querySelector('dialog.erp-dialog .proof-close-btn')?.click();
    await new Promise(r => setTimeout(r, 250));
    return !(document.querySelector('dialog.erp-dialog')?.open ?? false);
  })()`);
  assert(erpClosed, 'ERP / Plan dialog failed to close');
  report.pass2_meso.erpPlanDialog = { ...erpPlanTest, closedAfterClick: erpClosed };

  // 5A. Stage 5.12 Live Interactive Cargo Sandbox + Instantaneous Live Fuel Economy Weight Change
  const sandboxPassTest = await cdp.eval(`(async () => {
    const parseKmL = (txt) => Number.parseFloat(txt ?? '');
    const epochFuelKmL = parseKmL(document.querySelector('.fuel-hud__kml')?.textContent);

    document.querySelector('.erp-plan-btn')?.click();
    await new Promise(r => setTimeout(r, 350));
    const dialog = document.querySelector('dialog.erp-dialog');
    dialog?.querySelector('#tab-erp-sandbox')?.click();
    await new Promise(r => setTimeout(r, 200));

    const sandboxFuelBeforeText = dialog?.querySelector('.sandbox-fuel-bar')?.textContent?.trim() ?? '';
    const sandboxFuelBeforeKmL = parseKmL(dialog?.querySelector('.sandbox-fuel-bar__kml')?.textContent);

    const initialRows = dialog?.querySelectorAll('.sandbox-row').length ?? 0;
    dialog?.querySelector('.sandbox-add-btn')?.click();
    await new Promise(r => setTimeout(r, 150));
    const afterAddRows = dialog?.querySelectorAll('.sandbox-row').length ?? 0;

    // Edit custom box dimensions, kg, and qty on the newly added CUSTOM-1 row (+8,000 kg -> clear fuel economy drop!)
    const rows = [...(dialog?.querySelectorAll('.sandbox-row') ?? [])];
    const customRow = rows[rows.length - 1];
    const setNum = (el, val) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(el, String(val));
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const dimInputs = customRow?.querySelectorAll('.sandbox-dim-input');
    if (dimInputs && dimInputs.length >= 3) {
      setNum(dimInputs[0], '1100');
      setNum(dimInputs[1], '900');
      setNum(dimInputs[2], '950');
    }
    const kgInput = customRow?.querySelector('.sandbox-kg-input');
    const qtyInput = customRow?.querySelector('.sandbox-qty-input');
    if (kgInput) setNum(kgInput, '2400');
    if (qtyInput) setNum(qtyInput, '2');
    await new Promise(r => setTimeout(r, 150));

    const sandboxFuelHeavyKmL = parseKmL(dialog?.querySelector('.sandbox-fuel-bar__kml')?.textContent);

    // Lower back to 410 kg x 2 so manifest stays light & valid 10/10 Pass
    if (kgInput) setNum(kgInput, '410');
    await new Promise(r => setTimeout(r, 150));
    const sandboxFuelAfterKmL = parseKmL(dialog?.querySelector('.sandbox-fuel-bar__kml')?.textContent);

    // Pack & Verify in 3D (valid custom manifest -> 10/10 Pass)
    dialog?.querySelector('.sandbox-pack-btn')?.click();
    await new Promise(r => setTimeout(r, 650));
    const dialogClosedOnPack = !(document.querySelector('dialog.erp-dialog')?.open ?? false);
    const passHeadline = document.querySelector('.inspector-card__headline')?.textContent?.trim();
    const passVerdict = document.querySelector('.verdict-pill--pass')?.textContent?.trim();
    const hasReturnPill = !!document.querySelector('.sandbox-return-btn');
    const passDiagText = document.querySelector('.diagnostics-toggle__label')?.textContent?.trim();
    const mainHudSandboxKmL = parseKmL(document.querySelector('.fuel-hud__kml')?.textContent);

    // Now test instant 49 CFR §177.848 Hazmat rejection (Class 3 + Class 5.1)
    document.querySelector('.erp-plan-btn')?.click();
    await new Promise(r => setTimeout(r, 320));
    const d2 = document.querySelector('dialog.erp-dialog');
    d2?.querySelector('#tab-erp-sandbox')?.click();
    await new Promise(r => setTimeout(r, 180));
    d2?.querySelector('.sandbox-hazmat-test-btn')?.click();
    await new Promise(r => setTimeout(r, 150));
    d2?.querySelector('.sandbox-pack-btn')?.click();
    await new Promise(r => setTimeout(r, 750));

    const failHeadline = document.querySelector('.inspector-card__headline')?.textContent?.trim();
    const failSub = document.querySelector('.inspector-card__sub')?.textContent?.trim();
    const failCallouts = [...document.querySelectorAll('.scene-callout')].map(el => el.textContent?.trim());
    const failDiagText = document.querySelector('.diagnostics-toggle__label')?.textContent?.trim();
    return {
      epochFuelKmL,
      sandboxFuelBeforeText,
      sandboxFuelBeforeKmL,
      sandboxFuelHeavyKmL,
      sandboxFuelAfterKmL,
      mainHudSandboxKmL,
      initialRows,
      afterAddRows,
      dialogClosedOnPack,
      passHeadline,
      passVerdict,
      hasReturnPill,
      passDiagText,
      failHeadline,
      failSub,
      failCallouts,
      failDiagText,
    };
  })()`);
  assert(
    sandboxPassTest.afterAddRows === sandboxPassTest.initialRows + 1 &&
      sandboxPassTest.sandboxFuelBeforeText.includes('km/L') &&
      sandboxPassTest.sandboxFuelBeforeText.includes('MPG') &&
      sandboxPassTest.sandboxFuelBeforeText.includes('L/1000km') &&
      sandboxPassTest.sandboxFuelHeavyKmL < sandboxPassTest.sandboxFuelBeforeKmL &&
      sandboxPassTest.sandboxFuelAfterKmL > sandboxPassTest.sandboxFuelHeavyKmL &&
      sandboxPassTest.mainHudSandboxKmL !== sandboxPassTest.epochFuelKmL &&
      sandboxPassTest.dialogClosedOnPack &&
      sandboxPassTest.passHeadline === 'Sandbox Verified' &&
      sandboxPassTest.passVerdict === '10/10 Pass' &&
      sandboxPassTest.hasReturnPill &&
      sandboxPassTest.failHeadline === 'Sandbox Rejected' &&
      sandboxPassTest.failSub?.includes('Law 10 3PL Hazmat') &&
      sandboxPassTest.failCallouts.some((c) => c?.includes('3PL Hazmat Policy')),
    `Live Cargo Sandbox / Fuel Economy weight change test failed: ${JSON.stringify(sandboxPassTest)}`,
  );
  // Capture Stage 5.12 Live Cargo Sandbox 49 CFR §177.848 Hazmat Rejection 3D screenshot!
  report.screenshots.push(await cdp.screenshot('preview-stage512-sandbox.png'));

  // Return to Verified Epoch cleanly & verify SSOT unpolluted
  const sandboxReturn = await cdp.eval(`(async () => {
    document.querySelector('.sandbox-return-btn')?.click();
    await new Promise(r => setTimeout(r, 350));
    // Collapse diagnostics tray if auto-opened on rejection
    const tray = document.querySelector('#verifier-diagnostics-tray');
    if (tray) {
      document.querySelector('.diagnostics-toggle')?.click();
      await new Promise(r => setTimeout(r, 150));
    }
    return {
      headline: document.querySelector('.inspector-card__headline')?.textContent?.trim(),
      bannerGone: !document.querySelector('.sandbox-banner'),
    };
  })()`);
  assert(
    sandboxReturn.headline === '2 Trucks → 1 Truck' && sandboxReturn.bannerGone,
    `Return to Verified Epoch failed: ${JSON.stringify(sandboxReturn)}`,
  );
  report.pass2_meso.liveCargoSandbox = { ...sandboxPassTest, sandboxReturn };

  // 5B. Stage 5.14 Interactive 3D Real-Physics Drive Simulation (Bump / Curb Air vs Leaf, 3-Dot Safety Zoom, Brake Bulkhead Damage, PiP Auto-Hide, GVW-Adjusted MPG, Clamped Micro-Pins)
  const driveSimTest = await cdp.eval(`(async () => {
    const driveBtn = [...document.querySelectorAll('.cad-pill-btn')].find(b => b.textContent?.trim() === 'Drive Sim');
    driveBtn?.click();
    await new Promise(r => setTimeout(r, 700));
    const pop = document.querySelector('.drivesim-popover');
    const pipHiddenInDriveSim = !document.querySelector('.companion-card');
    const noDoublePopover = !document.querySelector('.edit-popover') && !document.querySelector('.explode-popover');
    const presetBtns = [...(pop?.querySelectorAll('.drivesim-pill-btn') ?? [])];
    const layerBtns = [...(pop?.querySelectorAll('.drivesim-layer-chip') ?? [])];
    const safetyBtns = [...(pop?.querySelectorAll('.safety-zone-btn') ?? [])];

    // Verify all 4 visual layers default ON (aria-pressed="true") and toggle independently
    const layersInitial = layerBtns.map(b => ({
      label: b.textContent?.trim(),
      pressed: b.getAttribute('aria-pressed'),
    }));
    const layerToggles = [];
    for (const lb of layerBtns) {
      lb.click();
      await new Promise(r => setTimeout(r, 100));
      const offState = lb.getAttribute('aria-pressed');
      lb.click();
      await new Promise(r => setTimeout(r, 100));
      const onState = lb.getAttribute('aria-pressed');
      layerToggles.push({
        label: lb.textContent?.trim(),
        offState,
        onState,
      });
    }

    // Contrast polish check: inactive Drive Sim pill = #1d1d1f, active Action Blue pill = #ffffff on #0066cc
    const activePill = presetBtns.find((b) => b.getAttribute('aria-pressed') === 'true');
    const inactivePill = presetBtns.find((b) => b.getAttribute('aria-pressed') === 'false');
    const contrastCheck = {
      inactiveColor: inactivePill ? getComputedStyle(inactivePill).color : null,
      activeColor: activePill ? getComputedStyle(activePill).color : null,
      activeBg: activePill ? getComputedStyle(activePill).backgroundColor : null,
    };

    const maneuvers = [];
    for (const pb of presetBtns) {
      pb.click();
      await new Promise(r => setTimeout(r, 260));
      maneuvers.push({
        label: pb.textContent?.trim(),
        pressed: pb.getAttribute('aria-pressed'),
        readout: pop?.querySelector('.drivesim-readout')?.textContent?.trim() ?? '',
      });
    }

    // Verify 3-Dot Safety Zone Zoom buttons (Frame / Axles / Cargo)
    const safetyZoomRes = [];
    for (const sb of safetyBtns) {
      sb.click();
      await new Promise(r => setTimeout(r, 200));
      safetyZoomRes.push({
        label: sb.textContent?.trim(),
        pressed: sb.getAttribute('aria-pressed'),
      });
    }
    // Click active Cargo dot again to smoothly return to ISO view
    safetyBtns[safetyBtns.length - 1]?.click();
    await new Promise(r => setTimeout(r, 220));

    // Switch to Bump / Curb & compare Air-Ride (1.5Hz) vs Leaf-Spring (3.5Hz)
    const bumpBtn = presetBtns.find(b => b.textContent?.includes('Bump / Curb'));
    bumpBtn?.click();
    await new Promise(r => setTimeout(r, 420));
    const suspBtn = pop?.querySelector('.drivesim-susp-btn');
    const beforeSusp = pop?.querySelector('.drivesim-readout')?.textContent?.trim() ?? '';
    const airCallouts = [...document.querySelectorAll('.scene-callout')].map(el => el.textContent?.trim());

    suspBtn?.click();
    await new Promise(r => setTimeout(r, 950));
    const afterSusp = pop?.querySelector('.drivesim-readout')?.textContent?.trim() ?? '';
    const leafCallouts = [...document.querySelectorAll('.scene-callout')].map(el => el.textContent?.trim());

    // Verify every projected callout stays strictly left of right-hand .inspector-card (zero overlap!)
    const inspRect = document.querySelector('.inspector-card')?.getBoundingClientRect();
    const leafCalloutOverlap = [...document.querySelectorAll('.scene-callout')].some((el) => {
      const r = el.getBoundingClientRect();
      return inspRect && r.right > inspRect.left + 2 && r.bottom > inspRect.top && r.top < inspRect.bottom;
    });

    return {
      popoverOpen: !!pop,
      pipHiddenInDriveSim,
      noDoublePopover,
      presetCount: presetBtns.length,
      presetLabels: presetBtns.map(b => b.textContent?.trim()),
      layerCount: layerBtns.length,
      safetyDotCount: safetyBtns.length,
      safetyZoomRes,
      layersInitial,
      layerToggles,
      maneuvers,
      beforeSusp,
      afterSusp,
      airCallouts,
      leafCallouts,
      leafCalloutOverlap,
      contrastCheck,
    };
  })()`);
  assert(
    driveSimTest.popoverOpen &&
      driveSimTest.pipHiddenInDriveSim &&
      driveSimTest.noDoublePopover &&
      driveSimTest.presetCount === 5 &&
      driveSimTest.presetLabels.includes('Bump / Curb') &&
      driveSimTest.layerCount === 4 &&
      driveSimTest.safetyDotCount === 3 &&
      driveSimTest.safetyZoomRes.every((z) => z.pressed === 'true') &&
      driveSimTest.contrastCheck?.inactiveColor === 'rgb(29, 29, 31)' &&
      (driveSimTest.contrastCheck?.activeColor === 'rgb(248, 250, 254)' ||
        driveSimTest.contrastCheck?.activeColor === 'rgb(255, 255, 255)') &&
      driveSimTest.contrastCheck?.activeBg === 'rgb(0, 102, 204)' &&
      driveSimTest.layersInitial.every((l) => l.pressed === 'true') &&
      driveSimTest.layerToggles.every((l) => l.offState === 'false' && l.onState === 'true') &&
      driveSimTest.beforeSusp.includes('1.38×') &&
      driveSimTest.beforeSusp.includes('MPG') &&
      driveSimTest.afterSusp.includes('2.52×') &&
      !driveSimTest.afterSusp.includes('2.8×') &&
      driveSimTest.leafCallouts.some((c) => c?.includes('Bump Shock · Leaf 3.5Hz') && c?.includes('2.52×')) &&
      !driveSimTest.leafCalloutOverlap,
    `Drive Sim Stage 5.14 test failed: ${JSON.stringify(driveSimTest)}`,
  );
  // Verify Uphill +6% drops GVW-adjusted MPG realistically vs flat Cruise
  const cruiseReadout = driveSimTest.maneuvers.find((m) => m.label === 'Cruise')?.readout ?? '';
  const uphillReadout = driveSimTest.maneuvers.find((m) => m.label === 'Uphill +6%')?.readout ?? '';
  const parseMpg = (s) => {
    const m = s.match(/(\d+(?:\.\d+)?)\s*MPG/);
    return m ? Number(m[1]) : NaN;
  };
  assert(
    parseMpg(cruiseReadout) > parseMpg(uphillReadout) && parseMpg(uphillReadout) > 1.0,
    `Expected Uphill +6% MPG < Cruise MPG: cruise="${cruiseReadout}" uphill="${uphillReadout}"`,
  );

  // Capture Stage 5.14 Bump / Curb + Leaf 3.5Hz hero screenshot!
  report.screenshots.push(await cdp.screenshot('preview-stage514-bump-leaf.png'));

  // Now switch back to Air 1.5Hz, activate Brake -7%, test Play/Pause & Bulkhead Impact clamping, and capture screenshot!
  const brakeDamageCheck = await cdp.eval(`(async () => {
    const pop = document.querySelector('.drivesim-popover');
    const suspBtn = pop?.querySelector('.drivesim-susp-btn');
    if (suspBtn?.textContent?.includes('Leaf')) {
      suspBtn.click();
      await new Promise(r => setTimeout(r, 140));
    }
    const brakeBtn = [...(pop?.querySelectorAll('.drivesim-pill-btn') ?? [])].find(b => b.textContent?.includes('Brake -7%'));
    brakeBtn?.click();
    await new Promise(r => setTimeout(r, 850));
    const pauseBtn = pop?.querySelector('.drivesim-icon-btn');
    const playStateBefore = pauseBtn?.getAttribute('aria-pressed');
    pauseBtn?.click();
    await new Promise(r => setTimeout(r, 120));
    const playStateAfter = pauseBtn?.getAttribute('aria-pressed');
    pauseBtn?.click();
    await new Promise(r => setTimeout(r, 420));
    const brakeCallouts = [...document.querySelectorAll('.scene-callout')].map(el => el.textContent?.trim());
    const inspRect = document.querySelector('.inspector-card')?.getBoundingClientRect();
    const brakeCalloutOverlap = [...document.querySelectorAll('.scene-callout')].some((el) => {
      const r = el.getBoundingClientRect();
      return inspRect && r.right > inspRect.left + 2 && r.bottom > inspRect.top && r.top < inspRect.bottom;
    });
    return { playStateBefore, playStateAfter, brakeCallouts, brakeCalloutOverlap };
  })()`);
  assert(
    brakeDamageCheck.playStateBefore === 'true' &&
      brakeDamageCheck.playStateAfter === 'false' &&
      brakeDamageCheck.brakeCallouts.some((c) => c?.includes('Bulkhead Impact')) &&
      !brakeDamageCheck.brakeCalloutOverlap,
    `Brake -7% bulkhead damage check failed: ${JSON.stringify(brakeDamageCheck)}`,
  );
  report.screenshots.push(await cdp.screenshot('preview-stage514-brake-damage.png'));

  // Turn Drive Sim OFF and reset grade to Flat 0% via Cruise so subsequent tests start clean
  await cdp.eval(`(async () => {
    const cruiseBtn = [...document.querySelectorAll('.drivesim-pill-btn')].find(b => b.textContent?.trim() === 'Cruise');
    cruiseBtn?.click();
    await new Promise(r => setTimeout(r, 120));
    const driveBtn = [...document.querySelectorAll('.cad-pill-btn')].find(b => b.textContent?.trim() === 'Drive Sim');
    driveBtn?.click();
    await new Promise(r => setTimeout(r, 700));
  })()`);
  report.pass2_meso.driveSim = { ...driveSimTest, brakeDamageCheck };

  // 5C. Direct 3D Mouse Crate Drag-and-Drop, 4 Pro CAD Controls, PiP Auto-Hide, Hand-Edited Export & 5 ISO/US Containers
  const editModeOpen = await cdp.eval(`(async () => {
    const editBtn = [...document.querySelectorAll('.cad-pill-btn')].find(b => b.textContent?.trim() === 'Edit');
    editBtn?.click();
    await new Promise(r => setTimeout(r, 400));
    const pop = document.querySelector('.edit-popover');
    const pipHiddenInEdit = !document.querySelector('.companion-card');
    const noDoublePopover = !document.querySelector('.drivesim-popover') && !document.querySelector('.explode-popover');
    const snapBtn = [...(pop?.querySelectorAll('.edit-tool-btn') ?? [])].find(b => b.textContent?.includes('Snap'));
    const sizeBtns = [...(pop?.querySelectorAll('.container-size-btn') ?? [])].map(b => ({
      label: b.textContent?.trim(),
      pressed: b.getAttribute('aria-pressed'),
    }));
    return {
      editPressed: editBtn?.getAttribute('aria-pressed'),
      popoverOpen: !!pop,
      pipHiddenInEdit,
      noDoublePopover,
      snapDefaultOn: snapBtn?.getAttribute('aria-pressed') === 'true',
      sizeBtns,
    };
  })()`);
  assert(
    editModeOpen.editPressed === 'true' &&
      editModeOpen.popoverOpen &&
      editModeOpen.pipHiddenInEdit &&
      editModeOpen.noDoublePopover &&
      editModeOpen.snapDefaultOn &&
      editModeOpen.sizeBtns.length === 5 &&
      editModeOpen.sizeBtns.some((s) => s.label === '40ft HC' && s.pressed === 'true'),
    `Edit mode open failed: ${JSON.stringify(editModeOpen)}`,
  );

  // Locate a crate in 3D canvas and perform a real 3D mouse drag-and-drop!
  let draggedCrate = null;
  const dragProbes = [
    [680, 450],
    [720, 470],
    [620, 440],
    [770, 490],
    [560, 430],
    [640, 480],
  ];
  for (const [px, py] of dragProbes) {
    await cdp.clickAt(px, py);
    await sleep(160);
    const before = await cdp.eval(`(() => {
      const el = document.querySelector('.box-inspector');
      if (!el || !el.querySelector('.inspector-close')) return null;
      return {
        sku: el.querySelector('.box-inspector__sku')?.textContent?.trim(),
        meta: el.querySelector('.box-inspector__meta')?.textContent?.trim(),
        pos: el.querySelector('.box-inspector__pos')?.textContent?.trim(),
      };
    })()`);
    if (before && before.pos?.startsWith('POS ')) {
      await cdp.drag(px, py, px - 135, py - 35, 10);
      await sleep(320);
      const after = await cdp.eval(`(() => ({
        sku: document.querySelector('.box-inspector__sku')?.textContent?.trim(),
        meta: document.querySelector('.box-inspector__meta')?.textContent?.trim(),
        pos: document.querySelector('.box-inspector__pos')?.textContent?.trim(),
        banner: document.querySelector('.sandbox-banner__label')?.textContent?.trim(),
        headline: document.querySelector('.inspector-card__headline')?.textContent?.trim(),
      }))()`);
      if (after.pos && after.pos !== before.pos) {
        draggedCrate = { start: [px, py], before, after };
        break;
      }
    }
  }
  assert(
    draggedCrate && draggedCrate.before.pos !== draggedCrate.after.pos,
    `3D mouse drag-and-drop did not move crate: ${JSON.stringify(draggedCrate)}`,
  );
  // Capture Stage 5.13 Edit Crates 3D drag screenshot!
  report.screenshots.push(await cdp.screenshot('preview-stage513-edit-drag.png'));

  // Test Snap toggle, Rotate 90 deg (R key + button), Undo, Redo, Auto-Fix, & Export Hand-Edited Layout
  const cadToolsRes = await cdp.eval(`(async () => {
    const pop = document.querySelector('.edit-popover');
    const getTool = (txt) => [...(pop?.querySelectorAll('.edit-tool-btn') ?? [])].find(b => b.textContent?.includes(txt));
    const snapBtn = getTool('Snap');
    snapBtn?.click();
    await new Promise(r => setTimeout(r, 100));
    const snapOff = snapBtn?.getAttribute('aria-pressed');
    snapBtn?.click();
    await new Promise(r => setTimeout(r, 100));
    const snapOn = snapBtn?.getAttribute('aria-pressed');

    const beforeRotDims = document.querySelector('.box-inspector__meta')?.textContent?.trim();
    const rotBtn = getTool('Rotate 90°');
    rotBtn?.click();
    await new Promise(r => setTimeout(r, 180));
    const afterRotDims = document.querySelector('.box-inspector__meta')?.textContent?.trim();

    const posBeforeUndo = document.querySelector('.box-inspector__pos')?.textContent?.trim();
    const undoBtn = getTool('Undo');
    undoBtn?.click();
    await new Promise(r => setTimeout(r, 180));
    const dimsAfterUndo = document.querySelector('.box-inspector__meta')?.textContent?.trim();

    const redoBtn = getTool('Redo');
    redoBtn?.click();
    await new Promise(r => setTimeout(r, 180));
    const dimsAfterRedo = document.querySelector('.box-inspector__meta')?.textContent?.trim();

    const autoFixBtn = getTool('Auto-Fix');
    autoFixBtn?.click();
    await new Promise(r => setTimeout(r, 380));
    const afterAutoFixDiag = document.querySelector('.diagnostics-toggle__label')?.textContent?.trim();

    // Verify ERP / Plan reflects Hand-Edited 3D layout for Forklift Loading Plan & CSV/JSON export
    document.querySelector('.erp-plan-btn')?.click();
    await new Promise(r => setTimeout(r, 350));
    const erpDialog = document.querySelector('dialog.erp-dialog');
    erpDialog?.querySelector('#tab-forklift-plan')?.click();
    await new Promise(r => setTimeout(r, 150));
    const planHeading = erpDialog?.querySelector('#panel-forklift-plan .proof-section__title')?.textContent?.trim();
    erpDialog?.querySelector('#tab-erp-sandbox')?.click();
    await new Promise(r => setTimeout(r, 150));
    const erpContainerBtns = [...(erpDialog?.querySelectorAll('.container-size-btn') ?? [])].map(b => b.textContent?.trim());
    erpDialog?.querySelector('.proof-close-btn')?.click();
    await new Promise(r => setTimeout(r, 250));

    return {
      snapOff,
      snapOn,
      beforeRotDims,
      afterRotDims,
      posBeforeUndo,
      dimsAfterUndo,
      dimsAfterRedo,
      afterAutoFixDiag,
      planHeading,
      erpContainerBtns,
    };
  })()`);
  assert(
    cadToolsRes.snapOff === 'false' &&
      cadToolsRes.snapOn === 'true' &&
      cadToolsRes.afterRotDims !== cadToolsRes.beforeRotDims &&
      cadToolsRes.dimsAfterUndo === cadToolsRes.beforeRotDims &&
      cadToolsRes.dimsAfterRedo === cadToolsRes.afterRotDims &&
      cadToolsRes.afterAutoFixDiag?.includes('10/10 Invariants Pass') &&
      cadToolsRes.planHeading?.includes('Hand-Edited 3D') &&
      cadToolsRes.erpContainerBtns.length === 5,
    `CAD convenience tools / hand-edited export failed: ${JSON.stringify(cadToolsRes)}`,
  );

  // Switch ISO/US Container Size to 53ft Van -> Drive Sim (verifies single sub-pill, zero double-stack!)
  const van53Res = await cdp.eval(`(async () => {
    const pop = document.querySelector('.edit-popover');
    const vanBtn = [...(pop?.querySelectorAll('.container-size-btn') ?? [])].find(b => b.textContent?.trim() === '53ft Van');
    vanBtn?.click();
    await new Promise(r => setTimeout(r, 850));
    const pressedBeforeDrive = vanBtn?.getAttribute('aria-pressed');
    const driveBtn = [...document.querySelectorAll('.cad-pill-btn')].find(b => b.textContent?.trim() === 'Drive Sim');
    driveBtn?.click();
    await new Promise(r => setTimeout(r, 800));
    const singleSubPill = Boolean(document.querySelector('.drivesim-popover')) && !document.querySelector('.edit-popover');
    return {
      pressed: pressedBeforeDrive,
      singleSubPill,
      sub: document.querySelector('.inspector-card__sub')?.textContent?.trim(),
      diag: document.querySelector('.diagnostics-toggle__label')?.textContent?.trim(),
      banner: document.querySelector('.sandbox-banner__label')?.textContent?.trim(),
    };
  })()`);
  assert(
    van53Res.pressed === 'true' &&
      van53Res.singleSubPill &&
      van53Res.sub?.includes('16,002') &&
      van53Res.sub?.includes('2,500') &&
      van53Res.sub?.includes('2,743') &&
      van53Res.diag?.includes('10/10 Invariants Pass'),
    `53ft Van container switch failed: ${JSON.stringify(van53Res)}`,
  );

  // Switch ISO/US Container Size to 20ft Std & verify "26 Stranded Units" callout stays strictly left of right-hand card!
  const std20Res = await cdp.eval(`(async () => {
    const editBtn = [...document.querySelectorAll('.cad-pill-btn')].find(b => b.textContent?.trim() === 'Edit');
    editBtn?.click();
    await new Promise(r => setTimeout(r, 350));
    const singleEditPill = Boolean(document.querySelector('.edit-popover')) && !document.querySelector('.drivesim-popover');
    const pop = document.querySelector('.edit-popover');
    const std20Btn = [...(pop?.querySelectorAll('.container-size-btn') ?? [])].find(b => b.textContent?.trim() === '20ft Std');
    std20Btn?.click();
    await new Promise(r => setTimeout(r, 950));
    const inspRect = document.querySelector('.inspector-card')?.getBoundingClientRect();
    const strandedCallout = [...document.querySelectorAll('.scene-callout')].find(el => el.textContent?.includes('Stranded'));
    const cRect = strandedCallout?.getBoundingClientRect();
    const calloutClampedLeft = !cRect || !inspRect || cRect.right <= inspRect.left + 2;
    return {
      pressed: std20Btn?.getAttribute('aria-pressed'),
      singleEditPill,
      calloutClampedLeft,
      sub: document.querySelector('.inspector-card__sub')?.textContent?.trim(),
      diag: document.querySelector('.diagnostics-toggle__label')?.textContent?.trim(),
      banner: document.querySelector('.sandbox-banner__label')?.textContent?.trim(),
    };
  })()`);
  assert(
    std20Res.pressed === 'true' &&
      std20Res.singleEditPill &&
      std20Res.calloutClampedLeft &&
      std20Res.sub?.includes('5,898') &&
      std20Res.sub?.includes('2,352') &&
      std20Res.sub?.includes('2,393'),
    `20ft Std container switch / callout clamp failed: ${JSON.stringify(std20Res)}`,
  );

  // Return to Verified Epoch & close Edit cleanly (and verify CompanionCard returns!)
  const editCleanup = await cdp.eval(`(async () => {
    document.querySelector('.sandbox-return-btn')?.click();
    await new Promise(r => setTimeout(r, 550));
    const editBtn = [...document.querySelectorAll('.cad-pill-btn')].find(b => b.textContent?.trim() === 'Edit');
    if (editBtn?.getAttribute('aria-pressed') === 'true') {
      editBtn?.click();
      await new Promise(r => setTimeout(r, 350));
    }
    return {
      headline: document.querySelector('.inspector-card__headline')?.textContent?.trim(),
      sub: document.querySelector('.inspector-card__sub')?.textContent?.trim(),
      editPopoverGone: !document.querySelector('.edit-popover'),
      pipRestored: !!document.querySelector('.companion-card'),
    };
  })()`);
  assert(
    editCleanup.headline === '2 Trucks → 1 Truck' &&
      editCleanup.sub?.includes('12,032') &&
      editCleanup.editPopoverGone &&
      editCleanup.pipRestored,
    `Edit cleanup / Return to Verified Epoch failed: ${JSON.stringify(editCleanup)}`,
  );
  report.pass2_meso.stage513EditAndContainers = {
    editModeOpen,
    draggedCrate,
    cadToolsRes,
    van53Res,
    std20Res,
    editCleanup,
  };

  // 5D. Stage 6 R2 Reproducer: Default WMS CSV -> Pack & Verify in 3D -> Drag CASE-DRY-001 onto EUR-RETAIL-001 (24 / 0 kg max)
  // Verify Cruise + Bump / Curb under both Air 1.5Hz and Leaf 3.5Hz display N/A · 24 kg / 0 kg max (ZERO 207% / 378%)!
  const wmsPackRes = await cdp.eval(`(async () => {
    document.querySelector('.erp-plan-btn')?.click();
    await new Promise(r => setTimeout(r, 350));
    const dlg = document.querySelector('dialog.erp-dialog');
    dlg?.querySelector('#tab-erp-sandbox')?.click();
    await new Promise(r => setTimeout(r, 200));
    const csvBtn = [...(dlg?.querySelectorAll('.erp-sample-pill') ?? [])].find(
      (b) => b.textContent?.trim() === 'WMS CSV',
    );
    csvBtn?.click();
    await new Promise(r => setTimeout(r, 200));
    const hcBtn = [...(dlg?.querySelectorAll('.container-size-btn') ?? [])].find(
      (b) => b.textContent?.trim() === '40ft HC',
    );
    if (hcBtn && hcBtn.getAttribute('aria-pressed') !== 'true') {
      hcBtn.click();
      await new Promise(r => setTimeout(r, 150));
    }
    dlg?.querySelector('.sandbox-pack-btn')?.click();
    await new Promise(r => setTimeout(r, 750));

    // Switch to Top view and open Edit mode for unobstructed 3D mouse drag of CASE-DRY-001 onto EUR-RETAIL-001
    const topBtn = [...document.querySelectorAll('.cad-pill-btn')].find((b) => b.textContent?.trim() === 'Top');
    topBtn?.click();
    await new Promise(r => setTimeout(r, 750));
    const editBtn = [...document.querySelectorAll('.cad-pill-btn')].find((b) => b.textContent?.trim() === 'Edit');
    editBtn?.click();
    await new Promise(r => setTimeout(r, 350));

    return {
      headline: document.querySelector('.inspector-card__headline')?.textContent?.trim(),
      banner: document.querySelector('.sandbox-banner__label')?.textContent?.trim(),
      editActive: editBtn?.getAttribute('aria-pressed') === 'true',
    };
  })()`);
  assert(
    wmsPackRes.headline === 'Sandbox Verified' && wmsPackRes.editActive,
    `Stage 6 WMS CSV sandbox pack failed: ${JSON.stringify(wmsPackRes)}`,
  );

  // Locate CASE-DRY-001 and EUR-RETAIL-001 centroids directly via real canvas clicks in Top view
  const caseDryHits = [];
  const eurRetailHits = [];
  for (let px = 620; px <= 920; px += 20) {
    for (let py = 340; py <= 520; py += 20) {
      await cdp.clickAt(px, py);
      await sleep(55);
      const sku = await cdp.eval(
        `document.querySelector('.box-inspector__sku')?.textContent?.trim() ?? null`,
      );
      if (sku === 'CASE-DRY-001') caseDryHits.push({ x: px, y: py });
      if (sku === 'EUR-RETAIL-001') eurRetailHits.push({ x: px, y: py });
    }
  }
  const avgPt = (pts) =>
    pts.length > 0
      ? {
          x: Math.round(pts.reduce((a, p) => a + p.x, 0) / pts.length),
          y: Math.round(pts.reduce((a, p) => a + p.y, 0) / pts.length),
        }
      : null;
  const caseDryPt = avgPt(caseDryHits);
  const eurRetailPt = avgPt(eurRetailHits);
  assert(
    caseDryPt && eurRetailPt,
    `Could not locate CASE-DRY-001 (${caseDryHits.length} hits) or EUR-RETAIL-001 (${eurRetailHits.length} hits) in Top view`,
  );

  // 5D-1. Smart Collision-Free Magnetic Docking (Snap ON): Dragging CASE-DRY-001 (24 kg) onto fragile EUR-RETAIL-001 (0 kg max)
  // MUST avoid crushing EUR-RETAIL-001 and dock cleanly collision-free (10/10 Pass, 0 crush violations)!
  await cdp.drag(caseDryPt.x, caseDryPt.y, eurRetailPt.x, eurRetailPt.y, 16);
  await sleep(450);

  const afterSnapOnDrag = await cdp.eval(`(async () => {
    const pos = document.querySelector('.box-inspector__pos')?.textContent?.trim() ?? '';
    const headline = document.querySelector('.inspector-card__headline')?.textContent?.trim() ?? '';
    const diag = document.querySelector('.diagnostics-toggle__label')?.textContent?.trim() ?? '';
    const editCallouts = [...document.querySelectorAll('.scene-callout')].map((el) => el.textContent?.trim() ?? '');

    // Undo so CASE-DRY-001 returns cleanly to its original floor position, then toggle Snap OFF for intentional Free-mode violation test
    const pop = document.querySelector('.edit-popover');
    const getTool = (txt) => [...(pop?.querySelectorAll('.edit-tool-btn') ?? [])].find((b) => b.textContent?.includes(txt));
    getTool('Undo')?.click();
    await new Promise(r => setTimeout(r, 320));
    const snapBtn = getTool('Snap');
    snapBtn?.click();
    await new Promise(r => setTimeout(r, 150));
    return {
      pos,
      headline,
      diag,
      editCallouts,
      snapOffAfterToggle: snapBtn?.getAttribute('aria-pressed') === 'false',
    };
  })()`);
  assert(
    afterSnapOnDrag.headline === 'Hand-Edited Pass' &&
      afterSnapOnDrag.diag.includes('10/10 Invariants Pass') &&
      !afterSnapOnDrag.pos.includes('960 mm') &&
      !afterSnapOnDrag.editCallouts.some((c) => c.includes('Crush Violation')) &&
      afterSnapOnDrag.snapOffAfterToggle,
    `Snap-ON collision-free fragile avoidance failed: ${JSON.stringify(afterSnapOnDrag)}`,
  );

  // 5D-2. Snap OFF (Free mode): Real 3D mouse drag of CASE-DRY-001 (24 kg) onto EUR-RETAIL-001 (max_load_kg = 0)
  // Intentionally stacks onto 0 kg fragile box to verify 10-law physics & N/A 24 kg / 0 kg max!
  await cdp.drag(caseDryPt.x, caseDryPt.y, eurRetailPt.x, eurRetailPt.y, 16);
  await sleep(450);

  const afterZeroLoadDrag = await cdp.eval(`(async () => {
    const pos = document.querySelector('.box-inspector__pos')?.textContent?.trim() ?? '';
    const headline = document.querySelector('.inspector-card__headline')?.textContent?.trim() ?? '';
    const sub = document.querySelector('.inspector-card__sub')?.textContent?.trim() ?? '';
    const editCallouts = [...document.querySelectorAll('.scene-callout')].map((el) => el.textContent?.trim() ?? '');

    // Restore Snap back ON before leaving Edit mode
    const snapBtn = [...document.querySelectorAll('.edit-popover .edit-tool-btn')].find((b) =>
      b.textContent?.includes('Snap'),
    );
    if (snapBtn?.getAttribute('aria-pressed') === 'false') {
      snapBtn.click();
      await new Promise(r => setTimeout(r, 120));
    }

    // Return to ISO camera before opening Drive Sim
    const isoBtn = [...document.querySelectorAll('.cad-pill-btn')].find((b) => b.textContent?.trim() === 'ISO');
    isoBtn?.click();
    await new Promise(r => setTimeout(r, 700));

    // Enter Drive Sim (starts on Cruise + Air 1.5Hz)
    const driveBtn = [...document.querySelectorAll('.cad-pill-btn')].find((b) => b.textContent?.trim() === 'Drive Sim');
    driveBtn?.click();
    await new Promise(r => setTimeout(r, 650));

    const readState = () => {
      const pop = document.querySelector('.drivesim-popover');
      const cargoBtn = [...(pop?.querySelectorAll('.safety-zone-btn') ?? [])].find((b) =>
        b.textContent?.includes('Cargo'),
      );
      return {
        suspLabel: pop?.querySelector('.drivesim-susp-btn')?.textContent?.trim() ?? '',
        cargoAria: cargoBtn?.getAttribute('aria-label') ?? '',
        cargoTitle: cargoBtn?.getAttribute('title') ?? '',
        cargoDotClass: cargoBtn?.querySelector('.safety-dot')?.className ?? '',
        readout: pop?.querySelector('.drivesim-readout')?.textContent?.trim() ?? '',
        callouts: [...document.querySelectorAll('.scene-callout')].map((el) => el.textContent?.trim() ?? ''),
      };
    };

    // Ensure Air 1.5Hz first on Cruise
    const suspBtn = document.querySelector('.drivesim-susp-btn');
    if (suspBtn?.textContent?.includes('Leaf')) {
      suspBtn.click();
      await new Promise(r => setTimeout(r, 300));
    }
    const cruiseAir = readState();

    // Switch to Leaf 3.5Hz on Cruise
    document.querySelector('.drivesim-susp-btn')?.click();
    await new Promise(r => setTimeout(r, 420));
    const cruiseLeaf = readState();

    // Switch to Bump / Curb on Leaf 3.5Hz (capture screenshot next!)
    const bumpBtn = [...document.querySelectorAll('.drivesim-pill-btn')].find((b) =>
      b.textContent?.includes('Bump / Curb'),
    );
    bumpBtn?.click();
    await new Promise(r => setTimeout(r, 650));
    const bumpLeaf = readState();

    return { pos, headline, sub, editCallouts, cruiseAir, cruiseLeaf, bumpLeaf };
  })()`);

  // Capture Live Chrome screenshot of Bump / Curb + Leaf 3.5Hz with N/A · 24 kg / 0 kg max (zero 378%!)
  report.screenshots.push(await cdp.screenshot('preview-stage6-zero-maxload.png'));

  const bumpAirAndCleanup = await cdp.eval(`(async () => {
    // Switch to Air 1.5Hz on Bump / Curb
    document.querySelector('.drivesim-susp-btn')?.click();
    await new Promise(r => setTimeout(r, 650));
    const pop = document.querySelector('.drivesim-popover');
    const cargoBtn = [...(pop?.querySelectorAll('.safety-zone-btn') ?? [])].find((b) =>
      b.textContent?.includes('Cargo'),
    );
    const bumpAir = {
      suspLabel: pop?.querySelector('.drivesim-susp-btn')?.textContent?.trim() ?? '',
      cargoAria: cargoBtn?.getAttribute('aria-label') ?? '',
      cargoTitle: cargoBtn?.getAttribute('title') ?? '',
      cargoDotClass: cargoBtn?.querySelector('.safety-dot')?.className ?? '',
      readout: pop?.querySelector('.drivesim-readout')?.textContent?.trim() ?? '',
      callouts: [...document.querySelectorAll('.scene-callout')].map((el) => el.textContent?.trim() ?? ''),
    };

    // Cleanly reset Cruise -> close Drive Sim -> Return to Verified Epoch
    const cruiseBtn = [...document.querySelectorAll('.drivesim-pill-btn')].find(
      (b) => b.textContent?.trim() === 'Cruise',
    );
    cruiseBtn?.click();
    await new Promise(r => setTimeout(r, 150));
    const driveBtn = [...document.querySelectorAll('.cad-pill-btn')].find(
      (b) => b.textContent?.trim() === 'Drive Sim',
    );
    driveBtn?.click();
    await new Promise(r => setTimeout(r, 450));
    document.querySelector('.sandbox-return-btn')?.click();
    await new Promise(r => setTimeout(r, 550));
    const tray = document.querySelector('#verifier-diagnostics-tray');
    if (tray) {
      document.querySelector('.diagnostics-toggle')?.click();
      await new Promise(r => setTimeout(r, 150));
    }
    return {
      bumpAir,
      restoredHeadline: document.querySelector('.inspector-card__headline')?.textContent?.trim(),
    };
  })()`);

  const zeroStates = [
    ['cruiseAir', afterZeroLoadDrag.cruiseAir],
    ['cruiseLeaf', afterZeroLoadDrag.cruiseLeaf],
    ['bumpLeaf', afterZeroLoadDrag.bumpLeaf],
    ['bumpAir', bumpAirAndCleanup.bumpAir],
  ];
  assert(
    afterZeroLoadDrag.headline === 'Layout Violation' &&
      afterZeroLoadDrag.pos.includes('960 mm') &&
      afterZeroLoadDrag.editCallouts.some((c) => c.includes('EUR-RETAIL-001 Crush Violation') && c.includes('24 kg / 0 kg max')),
    `Zero-max-load drag did not trigger expected 24 kg / 0 kg crush violation: ${JSON.stringify(afterZeroLoadDrag)}`,
  );
  for (const [label, st] of zeroStates) {
    const joined = `${st.cargoAria} | ${st.cargoTitle} | ${st.readout} | ${st.callouts.join(' || ')}`;
    assert(
      st.cargoDotClass.includes('safety-dot--crimson') &&
        st.cargoAria.includes('Critical') &&
        st.cargoAria.includes('N/A · 24 kg / 0 kg max') &&
        st.readout.includes('N/A · 24 kg / 0 kg max') &&
        !/207%|378%|150%/.test(joined),
      `Zero-max-load Drive Sim check failed on ${label}: ${JSON.stringify(st)}`,
    );
  }
  assert(
    afterZeroLoadDrag.bumpLeaf.callouts.some(
      (c) =>
        c.includes('Bump Shock · Leaf 3.5Hz') &&
        c.includes('EUR-RETAIL-001 N/A · 24 kg / 0 kg max') &&
        c.includes('2.52×') &&
        !/207%|378%|150%/.test(c),
    ),
    `Bump Leaf callout missing expected N/A · 24 kg / 0 kg max: ${JSON.stringify(afterZeroLoadDrag.bumpLeaf)}`,
  );
  assert(
    bumpAirAndCleanup.bumpAir.callouts.some(
      (c) =>
        c.includes('Bump Damped · Air 1.5Hz') &&
        c.includes('EUR-RETAIL-001 N/A · 24 kg / 0 kg max') &&
        c.includes('1.38×') &&
        !/207%|378%|150%/.test(c),
    ),
    `Bump Air callout missing expected N/A · 24 kg / 0 kg max: ${JSON.stringify(bumpAirAndCleanup.bumpAir)}`,
  );
  assert(
    bumpAirAndCleanup.restoredHeadline === '2 Trucks → 1 Truck',
    `Failed to restore verified epoch after zero-max-load E2E: ${JSON.stringify(bumpAirAndCleanup)}`,
  );
  report.pass2_meso.stage6ZeroMaxLoadReproducer = {
    wmsPackRes,
    caseDryPt,
    eurRetailPt,
    afterSnapOnDrag,
    afterZeroLoadDrag,
    bumpAir: bumpAirAndCleanup.bumpAir,
  };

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

  // 8. Copy command inside Proof Sheet (<details>)
  const copyRes = await cdp.eval(`(async () => {
    document.querySelector('.rpc-proof-btn')?.click();
    await new Promise(r => setTimeout(r, 450));
    const details = document.querySelector('#proof-details-disclosure');
    if (details && !details.open) {
      details.querySelector('summary')?.click();
      await new Promise(r => setTimeout(r, 150));
    }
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

  // 9. Portfolio-v1 Counterfactual Replay ("Remove -> truck comes back / Restore -> Minimum Proven U=LB")
  const portfolioOpen = await cdp.eval(`(async () => {
    document.querySelector('.portfolio-btn')?.click();
    await new Promise(r => setTimeout(r, 700));
    const dialog = document.querySelector('dialog.portfolio-dialog');
    const txt = dialog?.textContent ?? '';
    const truckCountBefore = dialog?.querySelectorAll('.portfolio-truck-card').length ?? 0;
    const lockedBefore = dialog?.querySelector('.portfolio-locked-strip')?.textContent?.trim() ?? '';
    const headerBadge = dialog?.querySelector('.portfolio-mode-tag')?.textContent?.trim() ?? '';
    const auditBar = dialog?.querySelector('.portfolio-audit-bar')?.textContent?.trim() ?? '';
    const lockedScope = dialog?.querySelector('.portfolio-locked-strip__scope')?.textContent?.trim() ?? '';
    return {
      isOpen: dialog?.open ?? false,
      hasLocalMatch:
        headerBadge.includes('Local match — Browser Recompute') &&
        !/anchored/i.test(headerBadge) &&
        auditBar.includes('Local match') &&
        !/anchored/i.test(auditBar) &&
        lockedScope.includes('Declared tag: FIXTURE — unverified in browser; CLI --check required'),
      has3to2: txt.includes('3 to 2 Trucks'),
      hasMinimumProven: txt.includes('Minimum proven under this model'),
      hasSyntheticMark: txt.includes('Synthetic Example'),
      truckCountBefore,
      lockedBefore,
    };
  })()`);
  assert(
    portfolioOpen.isOpen &&
      portfolioOpen.hasLocalMatch &&
      portfolioOpen.has3to2 &&
      portfolioOpen.hasMinimumProven &&
      portfolioOpen.hasSyntheticMark &&
      portfolioOpen.truckCountBefore === 2,
    `Portfolio initial state failed: ${JSON.stringify(portfolioOpen)}`,
  );
  report.screenshots.push(await cdp.screenshot('preview-portfolio-full.png'));

  const portfolioCounterfactual = await cdp.eval(`(async () => {
    const dialog = document.querySelector('dialog.portfolio-dialog');
    // Click Remove on UID 2 (Miner B)
    const rows = [...(dialog?.querySelectorAll('.portfolio-miner-row') ?? [])];
    const rowB = rows.find(r => r.textContent?.includes('UID 2'));
    rowB?.querySelector('.portfolio-toggle-btn')?.click();
    await new Promise(r => setTimeout(r, 250));
    const txtRemoved = dialog?.textContent ?? '';
    const truckCountRemoved = dialog?.querySelectorAll('.portfolio-truck-card').length ?? 0;
    const lockedDuringRemoval = dialog?.querySelector('.portfolio-locked-strip')?.textContent?.trim() ?? '';
    const rowC = [...(dialog?.querySelectorAll('.portfolio-miner-row') ?? [])].find(r => r.textContent?.includes('UID 1'));
    const rowCText = rowC?.textContent ?? '';
    return {
      has3to3: txtRemoved.includes('3 to 3 Trucks'),
      hasTruckReturned: txtRemoved.includes('+1 truck returned'),
      hasResidualPhiZero: rowCText.includes('Active phi 0') && rowCText.includes('Active Delta +0'),
      hasFullPhiDistinguished: rowCText.includes('Full phi 1/2'),
      truckCountRemoved,
      lockedDuringRemoval,
    };
  })()`);
  assert(
    portfolioCounterfactual.has3to3 &&
      portfolioCounterfactual.hasTruckReturned &&
      portfolioCounterfactual.hasResidualPhiZero &&
      portfolioCounterfactual.hasFullPhiDistinguished &&
      portfolioCounterfactual.truckCountRemoved === 3 &&
      portfolioCounterfactual.lockedDuringRemoval === portfolioOpen.lockedBefore,
    `Portfolio counterfactual removal failed: ${JSON.stringify(portfolioCounterfactual)}`,
  );
  report.screenshots.push(await cdp.screenshot('preview-portfolio-removed.png'));

  const portfolioRestoreAndPilot = await cdp.eval(`(async () => {
    const dialog = document.querySelector('dialog.portfolio-dialog');
    dialog?.querySelector('.portfolio-restore-all-btn')?.click();
    await new Promise(r => setTimeout(r, 200));
    const restoredTxt = dialog?.textContent ?? '';
    const restoredMinProven = restoredTxt.includes('3 to 2 Trucks') && restoredTxt.includes('Minimum proven under this model');

    // Switch to Pilot Round 28 (Proven Min) and verify 1 to 1 Truck + LB=1 + Minimum proven + ABSTAIN
    const presetBtns = [...(dialog?.querySelectorAll('.portfolio-preset-btn') ?? [])];
    const r28Btn = presetBtns.find(b => b.textContent?.includes('Pilot Round 28'));
    r28Btn?.click();
    await new Promise(r => setTimeout(r, 650));
    const r28Txt = dialog?.textContent ?? '';
    const r28Ok = r28Txt.includes('1 to 1 Truck') && r28Txt.includes('LB = 1') && r28Txt.includes('Minimum proven under this model') && r28Txt.includes('ABSTAIN');

    // Switch to Pilot Round 00 (Abstain) and verify ABSTAIN
    const r00Btn = presetBtns.find(b => b.textContent?.includes('Pilot Round 00'));
    r00Btn?.click();
    await new Promise(r => setTimeout(r, 650));
    const r00Txt = dialog?.textContent ?? '';
    const r00Ok = r00Txt.includes('ABSTAIN') && r00Txt.includes('No weights broadcast');

    dialog?.querySelector('.proof-close-btn')?.click();
    await new Promise(r => setTimeout(r, 200));
    return { restoredMinProven, r28Ok, r00Ok, closed: !(dialog?.open ?? false) };
  })()`);
  assert(
    portfolioRestoreAndPilot.restoredMinProven &&
      portfolioRestoreAndPilot.r28Ok &&
      portfolioRestoreAndPilot.r00Ok &&
      portfolioRestoreAndPilot.closed,
    `Portfolio restore/pilot rounds failed: ${JSON.stringify(portfolioRestoreAndPilot)}`,
  );
  report.pass2_meso.portfolioReplay = {
    portfolioOpen,
    portfolioCounterfactual,
    portfolioRestoreAndPilot,
  };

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
    const drawerRecomputed = dialog?.textContent?.includes('SHA-256 Verified 4/4') ?? false;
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
    { name: '390x844', width: 390, height: 844, dpr: 2, mobile: true, shot: 'preview-stage514-390.png' },
    { name: '360x800', width: 360, height: 800, dpr: 2, mobile: true, shot: null },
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
