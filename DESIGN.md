# Design: PackTensor Studio CAD Workbench (Apple Pro × Shapr3D)

The locked design system for the PackTensor millimeter-verified 3D cargo packing workstation (`web/`). Anchored to the light studio gallery restraint of `F:\AutonomousWork\references\awesome-design-md\design-md\apple\DESIGN.md` (`#f5f5f7` daylight canvas, `#ffffff` floating islands, `1px solid #e0e0e0` hairlines, `#1d1d1f` ink, single `#0066cc` Action Blue CTA) combined with Shapr3D floating CAD inspection ergonomics.

## System
- **Genre**: `modern-minimal` (App Screen: Light Studio 3D CAD Workbench)
- **Shape**: Full-viewport `#f5f5f7` daylight 3D WebGL stage (85%+ open canvas) framed by 4 whisper-quiet floating `#ffffff` islands:
  1. **Floating Top Bar**: `PackTensor` wordmark, segmented scenario switcher (`40ft Freight`, `Mixed E-Commerce`, `Insulated Pharma`), whisper-quiet outlined `ERP / Plan` trigger, live `test.finney` proof trigger (outlined), and single `#0066cc` Action Blue primary CTA (`Replay 4 Miners`).
  2. **Top-Right Compact Inspector Card (`300px`)**: Truck consolidation headline (`2 Trucks → 1 Truck` / `2 Trucks Required` / `Disqualified · 0.000 Reward`), container dimensions and packed count, 4-row clickable solver selector with crisp dark hairline active state, contextual attack-vector switcher (`Crush`, `Overlap 1mm`, `Float 0%`, `Clone Hash`, `LIFO Block`, `0.8g Tipping`, plus `Reefer Line` on Insulated Pharma), crate telemetry with material friction `μ`, blocking flags (`-x/+x/-y/+y`), and required lashing (`daN`), and expandable `9/9 Invariants Pass` statutory physics disclosure.
  3. **Bottom-Left Companion Card (`232px`)**: Toggleable architectural **Baseline FFD PiP Comparison** (clickable SVG schematic showing baseline utilization and stranded count) and **2D Top-Down CoG Axle Balance Reticle** (`L 40–60%`, `W 35–65%` dashed safe window with live computed CoG dot).
  4. **Bottom-Center Floating Shapr3D Pill Toolbar**: `ISO`, `Side`, `Top`, `Dock` camera presets plus `X-Ray` and expandable inline `Explode` slider.
- **Verification Proof Sheet**: Native `<dialog>` (`closedby="any"` with click-outside fallback, `overscroll-behavior: contain`) floating on the right over the receded 3D container, showing Honest Chain Provenance, Commit-Reveal & live in-browser SHA-256 recomputation, SVG `1 / 5 / 100 UIDs` Sybil Invariance proof, interactive adversarial attack jumps (`6/6` or `7/7`), reproducible `$ python -m pytest -q` CLI audit (`142/142 Python Engine`, `39/39 Python-TS Parity`, `0.73 ms Median`), and bottom statutory scope citations.
- **ERP & Loading Plan Sheet**: Whisper-quiet native `<dialog>` (`closedby="any"` with click-outside fallback) opened from the top-bar `ERP / Plan` pill with two tabs: **Forklift Loading Plan** (`Step 1..N` slider synced live with the 3D container + CSV/JSON export) and **ERP Import & Freight** (verbatim `EDI 204`, `Shopify JSON`, `WMS CSV` samples + strict client-side parser + user-editable reference Freightos FBX / Drewry WCI rate calculator).
- **3D Physical Law Overlays**: Subtle crisp dashed red `2,420 mm` ISO 1496-2 Red Load Line plane inside the Insulated Pharma Reefer container, crisp forward `-x` `0.8g` braking inertia arrows on unblocked tipping crates, LIFO rear-door obstruction vectors, and exact rational support-DAG load columns.
- **Theme**: `custom` (vibe: "Apple Pro daylight gallery meets Shapr3D precision CAD workbench")
- **Axes**: daylight-studio / SF-Pro-Inter + tabular-mono / single-action-blue · **Posture**: `restrained`

## Tokens
`web/src/styles.css` (`@layer tokens`) is the single source of truth. No raw color or `font-family` literals are permitted outside `:root`.

```css
:root {
  color-scheme: light;

  /* Apple Studio Daylight Surface Ladder */
  --bg-canvas: #f5f5f7;
  --surface-island: #ffffff;
  --surface-track: #f5f5f7;
  --surface-subtle: #fafafc;
  --surface-hover: #f0f0f4;
  --surface-active: #ebebef;
  --surface-code: #1d1d1f;

  /* Hairlines */
  --hairline: #e0e0e0;
  --hairline-soft: #ebebef;
  --hairline-strong: #c8c8ce;
  --hairline-active: #1d1d1f;

  /* Ink Hierarchy (WCAG >= 4.5:1 on #ffffff and #f5f5f7) */
  --ink-primary: #1d1d1f;
  --ink-secondary: #3a3a3c;
  --ink-muted: #58585d;
  --ink-subtle: #66666b;
  --ink-on-dark: #ffffff;

  /* Single Signature Primary Accent: Apple Action Blue */
  --accent: #0066cc;
  --accent-hover: #0055b3;
  --accent-disabled-bg: #527ba8;
  --accent-disabled-ink: #ffffff;
  --accent-soft: #edf4fc;
  --accent-ink: #ffffff;

  /* Semantic Physics Verifier States (Light-Surface High Contrast) */
  --emerald: #137333;
  --emerald-dot: #1e8e3e;
  --emerald-soft: #eaf6ee;
  --emerald-border: #a8dab5;

  --crimson: #c5221f;
  --crimson-bright: #d93025;
  --crimson-soft: #fceceb;
  --crimson-border: #f2b8b5;

  --amber: #9a5b00;
  --amber-soft: #fef4e5;
  --amber-border: #f3d093;

  /* Cargo Material Legend Swatches (synced with Three.js architectural PBR textures) */
  --cargo-heavy: #5b6068;
  --cargo-standard: #c9a77a;
  --cargo-fragile: #6e8da8;
  --cargo-insulated: #e4e7ec;

  /* Typography */
  --font-display: -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Inter', 'Segoe UI', sans-serif;
  --font-sans: -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Inter', 'Segoe UI', sans-serif;
  --font-mono: 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace;

  /* Geometry */
  --radius-xs: 6px;
  --radius-sm: 8px;
  --radius-md: 12px;
  --radius-lg: 14px;
  --radius-pill: 999px;
}
```

## Controls, Accessibility & Motion
- **Primary Action**: Single `#0066cc` filled CTA (`Replay 4 Miners`) with `#ffffff` ink (`5.57:1` contrast). All secondary controls use `#ffffff` outlined or `#f5f5f7` segmented treatments.
- **Focus & Keyboard**: Instant `2px solid var(--accent)` `:focus-visible` outline (`outline-offset: 2px`) on every interactive control; native `<dialog>.showModal()` focus trap, `closedby="any"` light dismiss + backdrop click fallback, and focus restoration to opener on `Escape`/close.
- **Motion**: Purposeful 60fps Apple Pro × Shapr3D hardware craft (`160ms–240ms cubic-bezier(0.22, 1, 0.36, 1)`) on GPU-only properties (`transform`, `opacity`, `background-color`, `border-color`, `color`, `box-shadow`), smooth ease-out 3D camera transitions and tactile crate settlement, zero decorative pulse/bounce/blink animations, and immediate halt under `@media (prefers-reduced-motion: reduce)`.
- **Responsive**: `overflow-x: clip` on `html`, `body`, `#root`, `.app-shell`; clean non-overlapping layout at `1440×900`, `390×844`, and `360×800` with zero clipped controls.
