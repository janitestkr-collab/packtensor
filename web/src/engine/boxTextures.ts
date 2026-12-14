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
  roughness: number;
  metalness: number;
}

/**
 * Architectural studio material palette synced with Apple Pro x Shapr3D aesthetic:
 * - heavy: matte anodized charcoal steel
 * - standard: natural birch/pine wood crate
 * - fragile: muted architectural steel-blue
 * - cold: crisp matte white insulated pharma unit
 */
export const CARGO_PALETTE: Record<CargoClass, ClassPalette> = {
  heavy: {
    base: '#61666e',
    panel: '#545961',
    rib: '#707680',
    strap: '#3f434a',
    stencil: '#d8dde6',
    tag: 'HEAVY',
    edgeHex: 0x3b3f46,
    roughness: 0.52,
    metalness: 0.24,
  },
  standard: {
    base: '#d4b891',
    panel: '#c8a87d',
    rib: '#dec6a3',
    strap: '#a6875c',
    stencil: '#5c462c',
    tag: 'WOOD',
    edgeHex: 0x8f714a,
    roughness: 0.82,
    metalness: 0.02,
  },
  fragile: {
    base: '#7a97b1',
    panel: '#6d8aa5',
    rib: '#8ca8c1',
    strap: '#54708a',
    stencil: '#eef5fb',
    tag: 'FRAGILE',
    edgeHex: 0x4d6880,
    roughness: 0.68,
    metalness: 0.06,
  },
  cold: {
    base: '#f1f3f6',
    panel: '#e7eaef',
    rib: '#ffffff',
    strap: '#c7cdd6',
    stencil: '#4e5663',
    tag: '-18C',
    edgeHex: 0xaeb5bf,
    roughness: 0.58,
    metalness: 0.04,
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

  // Matte architectural base surface
  ctx.fillStyle = palette.base;
  ctx.fillRect(0, 0, width, height);

  // Clean recessed architectural face
  ctx.fillStyle = palette.panel;
  ctx.fillRect(28, 28, width - 56, height - 56);

  // Material-specific micro-detailing
  if (cargoClass === 'heavy') {
    // Anodized stamped steel horizontal ribs
    ctx.fillStyle = palette.rib;
    for (let y = 56; y < height - 56; y += 52) {
      ctx.fillRect(42, y, width - 84, 10);
    }
    ctx.fillStyle = palette.strap;
    for (let y = 66; y < height - 56; y += 52) {
      ctx.fillRect(42, y, width - 84, 4);
    }
  } else if (cargoClass === 'standard') {
    // Natural wood crate vertical/horizontal slats & subtle grain
    ctx.fillStyle = palette.rib;
    ctx.globalAlpha = 0.45;
    for (let y = 40; y < height - 40; y += 64) {
      ctx.fillRect(32, y, width - 64, 4);
    }
    ctx.globalAlpha = 0.16;
    for (let x = 44; x < width - 44; x += 22) {
      ctx.fillRect(x, 32, 3, height - 64);
    }
    ctx.globalAlpha = 1;
    // Wooden cross battens
    ctx.fillStyle = palette.base;
    ctx.fillRect(width * 0.33 - 18, 20, 36, height - 40);
    ctx.fillRect(width * 0.67 - 18, 20, 36, height - 40);
  } else if (cargoClass === 'fragile') {
    // Clean matte steel-blue carton seam & corner framing
    ctx.fillStyle = palette.rib;
    ctx.globalAlpha = 0.25;
    ctx.fillRect(34, 34, width - 68, 12);
    ctx.globalAlpha = 1;
    ctx.fillStyle = palette.strap;
    ctx.fillRect(width * 0.5 - 4, 24, 8, height - 48);
  } else {
    // Insulated white pharma clamshell seam + thermal rib lines
    ctx.fillStyle = palette.strap;
    ctx.fillRect(32, height * 0.5 - 3, width - 64, 6);
    ctx.fillStyle = palette.rib;
    ctx.fillRect(36, 44, width - 72, 16);
    ctx.fillRect(36, height - 60, width - 72, 16);
  }

  // Structural bevel framing around perimeter
  ctx.strokeStyle = palette.rib;
  ctx.lineWidth = 10;
  ctx.strokeRect(14, 14, width - 28, height - 28);

  // Subtle architectural tension bands
  ctx.fillStyle = palette.strap;
  ctx.globalAlpha = cargoClass === 'cold' ? 0.55 : 0.72;
  ctx.fillRect(width * 0.22, 0, 14, height);
  ctx.fillRect(width * 0.78 - 14, 0, 14, height);
  ctx.globalAlpha = 1;

  // Pallet deck base strip at bottom edge
  ctx.fillStyle = cargoClass === 'standard' ? '#8c6e49' : palette.strap;
  ctx.fillRect(0, height - 26, width, 26);

  // Whisper-clean technical stencil mark (top-left)
  ctx.fillStyle = palette.stencil;
  ctx.globalAlpha = 0.78;
  ctx.font = '600 26px "JetBrains Mono", monospace';
  ctx.fillText(palette.tag, 56, 82);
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

  // Light satin studio container deck
  ctx.fillStyle = '#e5e7ec';
  ctx.fillRect(0, 0, width, height);

  // Subtle machined longitudinal plank lines
  ctx.fillStyle = '#dcdff0';
  ctx.globalAlpha = 0.35;
  for (let y = 20; y < height; y += 36) {
    ctx.fillRect(0, y, width, 6);
  }
  ctx.globalAlpha = 1;

  // Crisp millimeter grid graduations
  const meters = lengthMm / 1000;
  const maxMeter = Math.floor(meters);
  const majorStep = meters <= 8 ? 2 : 3;
  for (let m = 0; m <= maxMeter; m++) {
    const px = (m / meters) * width;
    const isMajor = m % majorStep === 0;
    ctx.strokeStyle = isMajor ? 'rgba(110, 118, 130, 0.38)' : 'rgba(110, 118, 130, 0.16)';
    ctx.lineWidth = isMajor ? 2.5 : 1.25;
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, height);
    ctx.stroke();

    if (isMajor) {
      ctx.fillStyle = 'rgba(72, 78, 88, 0.65)';
      ctx.font = '500 22px "JetBrains Mono", monospace';
      ctx.fillText(`${(m * 1000).toLocaleString()} mm`, Math.min(px + 10, width - 170), height - 18);
    }
  }

  // Subtle architectural centerline
  ctx.strokeStyle = 'rgba(0, 102, 204, 0.24)';
  ctx.lineWidth = 2;
  ctx.setLineDash([16, 12]);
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

  // Clean architectural studio bay apron blending with #f5f5f7
  ctx.fillStyle = '#eceef2';
  ctx.fillRect(0, 0, width, height);

  // Hairline concrete expansion joints
  ctx.strokeStyle = 'rgba(130, 136, 146, 0.14)';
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

  // Crisp subtle dock threshold edge strip
  ctx.fillStyle = '#dfe2e8';
  ctx.fillRect(0, 0, 28, height);
  ctx.fillStyle = 'rgba(197, 34, 31, 0.22)';
  ctx.fillRect(28, 0, 6, height);

  // Subtle architectural stencil label
  ctx.fillStyle = 'rgba(92, 98, 108, 0.42)';
  ctx.font = '600 30px "JetBrains Mono", monospace';
  ctx.fillText('STAGING BAY 04', 76, height - 52);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/**
 * Soft studio contact shadow underneath the container so the hardware form sits
 * naturally on the #f5f5f7 architectural sweep even under software WebGL.
 */
export function createContactShadowTexture(): THREE.CanvasTexture {
  const width = 512;
  const height = 256;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;

  ctx.clearRect(0, 0, width, height);
  const grad = ctx.createRadialGradient(
    width * 0.5,
    height * 0.5,
    height * 0.14,
    width * 0.5,
    height * 0.5,
    width * 0.48,
  );
  grad.addColorStop(0, 'rgba(29, 29, 31, 0.20)');
  grad.addColorStop(0.55, 'rgba(29, 29, 31, 0.11)');
  grad.addColorStop(0.85, 'rgba(29, 29, 31, 0.03)');
  grad.addColorStop(1, 'rgba(29, 29, 31, 0)');

  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
