import * as THREE from 'three';
import { CargoClass } from '../data/schema';

interface ClassPalette {
  base: string;
  panel: string;
  rib: string;
  strap: string;
  stencil: string;
  tag: string;
  edgeHex: number;
}

export const CARGO_PALETTE: Record<CargoClass, ClassPalette> = {
  heavy: {
    base: '#3b4454',
    panel: '#313947',
    rib: '#495468',
    strap: '#1c212b',
    stencil: '#cbd5e1',
    tag: 'HEAVY · BASE',
    edgeHex: 0x64748b,
  },
  standard: {
    base: '#8d6e48',
    panel: '#7e613e',
    rib: '#9e7d54',
    strap: '#4a3824',
    stencil: '#f5e6cf',
    tag: 'FREIGHT · STD',
    edgeHex: 0xc29b6b,
  },
  fragile: {
    base: '#2b5978',
    panel: '#234a65',
    rib: '#386e92',
    strap: '#143044',
    stencil: '#dbeafe',
    tag: '▲ FRAGILE',
    edgeHex: 0x60a5fa,
  },
  cold: {
    base: '#1f6a6b',
    panel: '#18595a',
    rib: '#2a8283',
    strap: '#103c3d',
    stencil: '#ccfbf1',
    tag: '-18°C · CRYO',
    edgeHex: 0x2dd4bf,
  },
};

const textureCache = new Map<CargoClass, THREE.CanvasTexture>();

export function getCargoTexture(cargoClass: CargoClass): THREE.CanvasTexture {
  const cached = textureCache.get(cargoClass);
  if (cached) return cached;

  const palette = CARGO_PALETTE[cargoClass];
  const width = 1024;
  const height = 512;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;

  // Base surface
  ctx.fillStyle = palette.base;
  ctx.fillRect(0, 0, width, height);

  // Inner recessed panel
  ctx.fillStyle = palette.panel;
  ctx.fillRect(24, 24, width - 48, height - 48);

  // Subtle industrial ribbing / corrugated grain
  ctx.fillStyle = palette.rib;
  if (cargoClass === 'heavy') {
    for (let y = 44; y < height - 44; y += 38) {
      ctx.fillRect(32, y, width - 64, 7);
    }
  } else if (cargoClass === 'cold') {
    for (let y = 40; y < height - 40; y += 44) {
      ctx.fillRect(32, y, width - 64, 14);
    }
  } else {
    ctx.globalAlpha = 0.22;
    for (let x = 32; x < width - 32; x += 18) {
      ctx.fillRect(x, 28, 5, height - 56);
    }
    ctx.globalAlpha = 1;
  }

  // Structural corner framing
  ctx.strokeStyle = palette.rib;
  ctx.lineWidth = 12;
  ctx.strokeRect(12, 12, width - 24, height - 24);

  // Dual tension straps
  ctx.fillStyle = palette.strap;
  ctx.fillRect(width * 0.24, 0, 22, height);
  ctx.fillRect(width * 0.76 - 22, 0, 22, height);

  // Center packing seam
  ctx.fillStyle = 'rgba(0,0,0,0.22)';
  ctx.fillRect(0, height * 0.5 - 3, width, 6);

  // Stencil label block (top-left, crisp unstretched proportions)
  ctx.fillStyle = 'rgba(8, 10, 14, 0.46)';
  ctx.fillRect(46, 44, 244, 62);
  ctx.fillStyle = palette.stencil;
  ctx.font = '700 26px "JetBrains Mono", monospace';
  ctx.fillText(palette.tag, 62, 84);

  // Technical barcode strip (bottom-right)
  ctx.fillStyle = palette.stencil;
  ctx.globalAlpha = 0.72;
  let bx = width - 208;
  const barWidths = [5, 2, 7, 3, 3, 6, 2, 5, 8, 2, 4, 6, 2, 5, 3, 7, 4];
  for (let i = 0; i < barWidths.length; i++) {
    ctx.fillRect(bx, height - 96, barWidths[i], 42);
    bx += barWidths[i] + 5;
  }
  ctx.globalAlpha = 1;

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  textureCache.set(cargoClass, texture);
  return texture;
}

export function createContainerFloorTexture(lengthMm = 12032): THREE.CanvasTexture {
  const width = 2048;
  const height = 512;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;

  // Milled steel deck base
  ctx.fillStyle = '#11151d';
  ctx.fillRect(0, 0, width, height);

  // Longitudinal marine plywood / steel plank ribs
  ctx.fillStyle = '#161b25';
  for (let y = 16; y < height; y += 32) {
    ctx.fillRect(0, y, width, 10);
  }

  // Meter & millimeter grid lines
  const meters = lengthMm / 1000;
  const maxMeter = Math.floor(meters);
  const majorStep = meters <= 8 ? 2 : 3;
  for (let m = 0; m <= maxMeter; m++) {
    const px = (m / meters) * width;
    const isMajor = m % majorStep === 0;
    ctx.strokeStyle = isMajor ? 'rgba(148, 163, 184, 0.34)' : 'rgba(148, 163, 184, 0.12)';
    ctx.lineWidth = isMajor ? 3 : 1.5;
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, height);
    ctx.stroke();

    if (isMajor) {
      ctx.fillStyle = 'rgba(203, 213, 225, 0.58)';
      ctx.font = '600 24px "JetBrains Mono", monospace';
      ctx.fillText(`${(m * 1000).toLocaleString()} mm`, Math.min(px + 10, width - 170), height - 18);
    }
  }

  // Centerline guide
  ctx.strokeStyle = 'rgba(245, 158, 11, 0.28)';
  ctx.lineWidth = 2;
  ctx.setLineDash([18, 14]);
  ctx.beginPath();
  ctx.moveTo(0, height * 0.5);
  ctx.lineTo(width, height * 0.5);
  ctx.stroke();
  ctx.setLineDash([]);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

export function createLoadingDockTexture(): THREE.CanvasTexture {
  const width = 1024;
  const height = 1024;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#0d1016';
  ctx.fillRect(0, 0, width, height);

  // Subtle concrete tile joints
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
  ctx.lineWidth = 2;
  for (let x = 0; x < width; x += 128) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
    ctx.stroke();
  }
  for (let y = 0; y < height; y += 128) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.stroke();
  }

  // Dock threshold safety chevron strip on left edge (adjacent to container doors)
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, 52, height);
  ctx.clip();
  ctx.fillStyle = '#1f242e';
  ctx.fillRect(0, 0, 52, height);
  ctx.fillStyle = 'rgba(245, 158, 11, 0.48)';
  for (let y = -100; y < height + 100; y += 56) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(52, y + 28);
    ctx.lineTo(52, y + 52);
    ctx.lineTo(0, y + 24);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();

  // Subtle stencil text on loading bay apron
  ctx.fillStyle = 'rgba(148, 163, 184, 0.25)';
  ctx.font = '700 36px "JetBrains Mono", monospace';
  ctx.fillText('LOADING DOCK · BAY 04', 96, height - 56);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}
