# Design: PackTensor Local Replay Arena

The locked design system for the PackTensor millimeter-verified 3D cargo packing workstation (`web/`). Anchored strictly to the dark precision engineering discipline of `F:\AutonomousWork\references\awesome-design-md\design-md\linear.app\DESIGN.md` (deep solid obsidian canvas, opaque charcoal panels, `1px` structural hairlines, zero decorative glassmorphism or neon glows) and `F:\AutonomousWork\references\awesome-design-md\design-md\vercel\DESIGN.md` (geometric sans UI paired with tabular monospace telemetry).

## System
- **Genre**: `modern-minimal` (App Screen: 3D CAD Inspection Workbench)
- **Shape**: Dominant full-viewport 3D WebGL container stage framed by a minimal fixed top bar, compact top-left verdict strip, right CAD camera rail, a lean bottom segmented solver command strip with a single expandable diagnostics popover, and a native `<dialog>` proof drawer
- **Theme**: `custom` (vibe: "solid obsidian precision CAD telemetry workbench")
- **Axes**: solid-obsidian / geometric-sans + tabular-mono / industrial-safety-amber · **Posture**: `restrained` (amber accent reserved exclusively for the single primary replay action, active underline indicator, and keyboard `:focus-visible`)
- **Anti-Slop Structural Rules**:
  - **No Bento Card Walls**: Solver candidates live inside one unified hairline-divided horizontal CAD selector rail (`.miner-strip`), never 4 detached glowing cards repeating top-HUD metrics.
  - **No Permanent Pill Walls**: The 6 millimeter physics invariants collapse behind a single unified expandable diagnostics trigger (`6/6 Invariants Pass`) so the 3D container dominates the viewport on every screen size.
  - **No Glassmorphism / Neon Glows**: Solid charcoal surfaces (`#0b0e14`, `#0e1118`, `#151a24`) separated by crisp `1px` borders; zero `backdrop-filter: blur()` and zero chromatic neon drop-shadows.

## Tokens
`web/src/styles.css` (`@layer tokens`) is the single source of truth. No raw color or `font-family` literals are permitted outside `:root`.

```css
:root {
  color-scheme: dark;

  /* Solid Obsidian & Charcoal Surface Ladder (Linear-anchored) */
  --bg-canvas: #06080c;
  --surface-bar: #090c12;
  --surface-panel: #0b0e15;
  --surface-solid: #0e1118;
  --surface-section: #11151f;
  --surface-recessed: #080a0f;
  --surface-hover: #161b26;
  --surface-active: #1b2130;
  --hairline: rgba(148, 163, 184, 0.16);
  --hairline-strong: rgba(148, 163, 184, 0.30);

  /* Ink Hierarchy */
  --ink-primary: #f7f8f8;
  --ink-secondary: #dbe3ee;
  --ink-muted: #b0bccd;
  --ink-subtle: #94a3b8;

  /* Single Signature Primary Accent: Industrial Safety Amber */
  --accent: #f59e0b;
  --accent-hover: #fbbf24;
  --accent-ink: #090a0d;
  --accent-disabled-bg: #6b4e16;
  --accent-disabled-ink: #f7f8f8;

  /* Semantic Physics Verifier States */
  --emerald: #10b981;
  --emerald-bright: #34d399;
  --crimson: #ef4444;
  --crimson-bright: #f87171;

  /* Cargo Material Legend Swatches (synced with Three.js PBR box textures) */
  --cargo-heavy: #495468;
  --cargo-standard: #9e7d54;
  --cargo-fragile: #386e92;
  --cargo-insulated: #2a8283;

  /* Typography */
  --font-sans: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  --font-mono: 'JetBrains Mono', ui-monospace, SFMono-Regular, monospace;

  /* Geometry & 4px Spacing Scale */
  --radius-xs: 4px;
  --radius-sm: 6px;
  --radius-md: 8px;
  --radius-pill: 999px;
}
```

## Controls & Accessibility
- **Primary Action**: Solid `--accent` (`#f59e0b`) fill, `--accent-ink` (`#090a0d`) text, flat borderless precision fill (no neon glow). Disabled state swaps fill (`--accent-disabled-bg`), ink (`--accent-disabled-ink`, contrast > 6:1), and cursor (`not-allowed`), plus native `disabled`.
- **Secondary Controls**: Outlined or hairline-divided solid segments; active solver indicated by crisp `2px` semantic bottom bar (`--accent` / `--emerald` / `--crimson`) and `--surface-active` elevation.
- **Focus & Keyboard**: Instant `2px solid var(--accent)` `:focus-visible` outline (`outline-offset: 2px`) on every control; native `<dialog>.showModal()` focus trap and opener focus restoration on `Escape`/close.
- **Copy Discipline**: Sentence-case labels in body face (no tracked all-caps badges, no eyebrow tags above headings, no em-dashes, no multi-middle-dot meta strings). Monospace is restricted to numeric readouts, millimeter coordinates, SHA-256 hashes, and CLI commands.

## Motion
- **Character**: `severe` / crisp CAD transitions (`120ms–180ms` ease).
- **GPU-Only Properties**: Only `transform`, `opacity`, `background-color`, `border-color`, and `color` transition (progress and weight bars animate `transform: scaleX()`).
- **Reduced Motion**: `@media (prefers-reduced-motion: reduce)` halts all animations and transitions immediately.

## Responsive Invariants
- `overflow-x: clip` on `html` and `body`; `width: 100%` (never `100vw`) across `360×800`, `390×844`, and `1440×900`.
- Mobile header (`<= 680px`) uses three clean rows (wordmark + live head pill, full-width tagline, full-width scenario switcher) so neither tagline nor Finney block height truncates.
- Unified diagnostics trigger + lean segmented solver rail maximizes 3D container viewport space on both desktop and narrow mobile screens.

## Exports
- Primary token & component sheet: `D:\slave2-work\packtensor\web\src\styles.css` (`@layer tokens`)
