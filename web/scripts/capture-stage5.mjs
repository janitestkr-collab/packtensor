import { spawn } from 'node:child_process';
import { writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = resolve(__dirname, '..');
const TMP_PROFILE = 'D:\\slave2-work\\tmp\\chrome-stage5-profile';
const PORT = 4179;
const CDP_PORT = 9229;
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

  async screenshot(filename) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    const outPath = resolve(WEB_DIR, filename);
    writeFileSync(outPath, Buffer.from(data, 'base64'));
    console.log(`Captured ${outPath}`);
  }

  close() {
    this.ws.close();
  }
}

mkdirSync(TMP_PROFILE, { recursive: true });

const preview = spawn(
  process.execPath,
  [resolve(WEB_DIR, 'node_modules/vite/bin/vite.js'), 'preview', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'],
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

const consoleErrors = [];
const pageErrors = [];

try {
  await waitForHttp(`http://127.0.0.1:${PORT}/`);
  const targetsRes = await waitForHttp(`http://127.0.0.1:${CDP_PORT}/json/list`);
  const targets = await targetsRes.json();
  const pageTarget = targets.find((t) => t.type === 'page') ?? targets[0];
  if (!pageTarget?.webSocketDebuggerUrl) {
    throw new Error('No CDP page target found');
  }

  const cdp = new CDPClient(pageTarget.webSocketDebuggerUrl);
  await cdp.connect();

  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });

  cdp.on('Runtime.consoleAPICalled', (params) => {
    if (params.type === 'error') {
      const txt = params.args.map((a) => a.value ?? a.description ?? '').join(' ');
      consoleErrors.push(txt);
    }
  });
  cdp.on('Runtime.exceptionThrown', (params) => {
    pageErrors.push(params.exceptionDetails?.text ?? 'Unknown exception');
  });

  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
  await sleep(2400);

  // 1. 1440px Baseline
  await cdp.screenshot('preview-stage5-1440.png');
  const checks1440 = await cdp.eval(`(() => ({
    overflowX: document.documentElement.scrollWidth > window.innerWidth,
    cta: document.querySelector('.dispatch-cta')?.textContent?.trim(),
    hasDollar: document.body.innerText.includes('$1,840') || document.body.innerText.includes('$1,480') || document.body.innerText.includes('$2,650'),
    pinText: document.querySelector('.scene-callout')?.textContent?.trim() ?? null,
    webglCanvas: !!document.querySelector('canvas'),
  }))()`);
  console.log('1440 checks:', JSON.stringify(checks1440));

  // 2. Click Winner (Beam + LNS) -> capture preview-stage5-winner.png
  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('.miner-btn')].find(b => b.textContent.includes('Beam + LNS'));
    btn?.click();
  })()`);
  await sleep(2100);
  await cdp.screenshot('preview-stage5-winner.png');

  // 3. Click Cheater -> capture preview-stage5-cheater.png
  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('.miner-btn')].find(b => b.textContent.includes('Adversarial Cheater'));
    btn?.click();
  })()`);
  await sleep(1100);
  await cdp.screenshot('preview-stage5-cheater.png');

  // Verify Cold-Chain uses "insulated unit", not "carton"
  const coldChainCheck = await cdp.eval(`(async () => {
    const coldBtn = [...document.querySelectorAll('.scenario-pill')].find(b => b.textContent.includes('Insulated Pharma'));
    coldBtn?.click();
    await new Promise(r => setTimeout(r, 250));
    const cheatBtn = [...document.querySelectorAll('.miner-btn')].find(b => b.textContent.includes('Adversarial Cheater'));
    cheatBtn?.click();
    await new Promise(r => setTimeout(r, 250));
    const summary = cheatBtn?.querySelector('.miner-btn__sub')?.textContent ?? '';
    const freightBtn = [...document.querySelectorAll('.scenario-pill')].find(b => b.textContent.includes('40ft Freight'));
    freightBtn?.click();
    await new Promise(r => setTimeout(r, 300));
    return { summary, hasInsulated: summary.includes('insulated unit'), hasCarton: summary.toLowerCase().includes('carton') };
  })()`);
  console.log('Cold-chain item_class check:', JSON.stringify(coldChainCheck));

  // Verify replay disables miner cards
  const replayDisableCheck = await cdp.eval(`(async () => {
    const cta = document.querySelector('.dispatch-cta');
    cta?.click();
    await new Promise(r => setTimeout(r, 150));
    const disabledAll = [...document.querySelectorAll('.miner-btn')].every(b => b.disabled === true);
    await new Promise(r => setTimeout(r, 2300));
    const enabledAfter = [...document.querySelectorAll('.miner-btn')].every(b => b.disabled === false);
    return { disabledAll, enabledAfter };
  })()`);
  console.log('Replay disabled check:', JSON.stringify(replayDisableCheck));

  // 4. Open Local Proof Drawer -> check focus & SHA-256 recompute -> capture preview-stage5-proof.png
  await cdp.eval(`(() => {
    const btn = document.querySelector('.rpc-pulse--btn');
    btn?.focus();
    btn?.click();
  })()`);
  await sleep(1000);
  const proofCheck = await cdp.eval(`(() => {
    const dialog = document.querySelector('dialog.proof-dialog');
    return {
      isOpen: dialog?.open ?? false,
      focusInsideDialog: dialog?.contains(document.activeElement) ?? false,
      eyebrow: dialog?.querySelector('.proof-drawer__eyebrow')?.textContent?.trim(),
      hasSybil: dialog?.textContent?.includes('Sybil 1→100 Cluster Invariant') ?? false,
      hasPytestCmd: dialog?.textContent?.includes('python -m pytest -q') ?? false,
      hasOld42Pass: dialog?.textContent?.includes('42/42 PASS') ?? false,
      hasRecomputed: dialog?.textContent?.includes('RECOMPUTED 4/4') ?? false,
    };
  })()`);
  console.log('Proof drawer check:', JSON.stringify(proofCheck));
  await cdp.screenshot('preview-stage5-proof.png');

  // Test Escape closes dialog & returns focus to trigger button
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(400);
  const escCheck = await cdp.eval(`(() => ({
    dialogClosed: !(document.querySelector('dialog.proof-dialog')?.open ?? false),
    focusReturnedToBtn: document.activeElement?.classList?.contains('rpc-pulse--btn') ?? false,
  }))()`);
  console.log('Escape focus return check:', JSON.stringify(escCheck));

  // 5. Switch to Baseline FFD and 390x844 mobile viewport -> capture preview-stage5-390.png
  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('.miner-btn')].find(b => b.textContent.includes('Baseline FFD'));
    btn?.click();
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  })()`);
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true,
  });
  await sleep(1800);

  const mobileCheck = await cdp.eval(`(() => {
    const pin = document.querySelector('.scene-callout');
    const pinRect = pin?.getBoundingClientRect();
    const title = document.querySelector('.hero-title__compact');
    const titleRect = title?.getBoundingClientRect();
    const vToggle = document.querySelector('.mobile-verifier-toggle');
    const vRect = vToggle?.getBoundingClientRect();
    return {
      innerWidth: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
      pinText: pin?.textContent?.trim() ?? null,
      pinInViewport: pinRect ? (pinRect.left >= 0 && pinRect.right <= 390 && pinRect.top >= 0 && pinRect.bottom <= 844) : false,
      compactTitleVisible: titleRect ? (titleRect.width > 0 && titleRect.height > 0) : false,
      verifierToggleVisible: vRect ? (vRect.width > 0 && vRect.height > 0) : false,
    };
  })()`);
  console.log('390px mobile check:', JSON.stringify(mobileCheck));
  await cdp.screenshot('preview-stage5-390.png');

  console.log('Console errors:', consoleErrors.length, consoleErrors);
  console.log('Page errors:', pageErrors.length, pageErrors);

  cdp.close();

  if (consoleErrors.length > 0 || pageErrors.length > 0 || mobileCheck.overflowX) {
    process.exitCode = 1;
  }
} finally {
  chrome.kill();
  preview.kill();
  try {
    rmSync(TMP_PROFILE, { recursive: true, force: true });
  } catch {
    // ignore cleanup race
  }
}
