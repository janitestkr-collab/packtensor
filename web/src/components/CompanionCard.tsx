import React from 'react';
import { ContainerSpec, MinerId, VerificationResult } from '../data/schema';

export type CompanionMode = 'baseline' | 'cog';

interface CompanionCardProps {
  mode: CompanionMode;
  onModeChange: (mode: CompanionMode) => void;
  container: ContainerSpec;
  activeMiner: MinerId;
  activeVerification: VerificationResult;
  baselineVerification: VerificationResult;
  isRacing: boolean;
  compareMode: boolean;
  onToggleCompare: () => void;
}

export const CompanionCard: React.FC<CompanionCardProps> = ({
  mode,
  onModeChange,
  container,
  activeVerification,
  baselineVerification,
  isRacing,
  compareMode,
  onToggleCompare,
}) => {
  const baselineFillPct = (baselineVerification.fillRatio * 100).toFixed(2);
  const strandedCount = baselineVerification.strandedCount;

  // Real computed Center-of-Gravity ratios inside container [0, 1]
  const cogLRatio = Math.min(
    1,
    Math.max(0, activeVerification.cogMm.x / Math.max(1, container.lengthMm)),
  );
  const cogWRatio = Math.min(
    1,
    Math.max(0, activeVerification.cogMm.z / Math.max(1, container.widthMm)),
  );
  const cogLPct = (cogLRatio * 100).toFixed(1);
  const cogWPct = (cogWRatio * 100).toFixed(1);
  // CoG Axle Balance status reflects the actual axle balance invariant (independent of crush/overlap)
  const cogPass = activeVerification.cogInSafeZone;

  // Safe CoG window geometry in SVG viewBox (184 x 60 inner container rect: x=12..196, y=16..76)
  const rectX = 12;
  const rectY = 18;
  const rectW = 184;
  const rectH = 58;
  const safeX = rectX + container.safeCogBox.xMinRatio * rectW;
  const safeW = (container.safeCogBox.xMaxRatio - container.safeCogBox.xMinRatio) * rectW;
  const safeY = rectY + container.safeCogBox.zMinRatio * rectH;
  const safeH = (container.safeCogBox.zMaxRatio - container.safeCogBox.zMinRatio) * rectH;
  const dotX = rectX + cogLRatio * rectW;
  const dotY = rectY + cogWRatio * rectH;

  return (
    <aside className="companion-card" aria-label="Baseline comparison and axle balance">
      <div className="companion-card__head">
        <span className="companion-card__title">
          {mode === 'baseline' ? 'Baseline FFD' : 'CoG Axle Balance'}
        </span>
        <div className="companion-switch" role="group" aria-label="Companion view mode">
          <button
            type="button"
            className="companion-switch__btn"
            aria-pressed={mode === 'baseline'}
            onClick={() => onModeChange('baseline')}
          >
            PiP
          </button>
          <button
            type="button"
            className="companion-switch__btn"
            aria-pressed={mode === 'cog'}
            onClick={() => onModeChange('cog')}
          >
            CoG
          </button>
        </div>
      </div>

      {mode === 'baseline' ? (
        <button
          type="button"
          className="pip-trigger"
          disabled={isRacing}
          aria-pressed={compareMode}
          aria-label={
            compareMode
              ? `Exit 2 Trucks vs 1 Truck 3D compare mode (${baselineFillPct}%)`
              : `Compare Baseline FFD (${baselineFillPct}%, ${strandedCount} stranded) vs PackTensor in 3D`
          }
          onClick={onToggleCompare}
        >
          <div className="pip-preview" aria-hidden="true">
            <svg viewBox="0 0 212 96" className="pip-svg">
              {/* Isometric container wireframe */}
              <polygon
                points="28,44 128,12 186,36 86,68"
                className="pip-svg__floor"
              />
              {/* Packed baseline blocks inside */}
              <polygon points="36,42 74,30 98,40 60,52" className="pip-svg__block-top" />
              <polygon points="36,42 60,52 60,64 36,54" className="pip-svg__block-side" />
              <polygon points="60,52 98,40 98,52 60,64" className="pip-svg__block-front" />

              <polygon points="78,28 118,16 142,26 102,38" className="pip-svg__block-top-alt" />
              <polygon points="78,28 102,38 102,50 78,40" className="pip-svg__block-side-alt" />
              <polygon points="102,38 142,26 142,38 102,50" className="pip-svg__block-front-alt" />

              {/* Stranded cargo highlighted in muted crimson outside rear doors */}
              {strandedCount > 0 && (
                <>
                  <polygon points="146,52 164,46 178,52 160,58" className="pip-svg__stranded-top" />
                  <polygon points="146,52 160,58 160,72 146,66" className="pip-svg__stranded-side" />
                  <polygon points="160,58 178,52 178,66 160,72" className="pip-svg__stranded-front" />

                  <polygon points="122,64 138,59 152,65 136,70" className="pip-svg__stranded-top" />
                  <polygon points="122,64 136,70 136,82 122,76" className="pip-svg__stranded-side" />
                  <polygon points="136,70 152,65 152,77 136,82" className="pip-svg__stranded-front" />
                </>
              )}

              {/* Outer container architectural edges */}
              <polygon
                points="28,22 128,-10 186,14 86,46"
                transform="translate(0,18)"
                className="pip-svg__wire"
              />
              <line x1="28" y1="40" x2="28" y2="62" className="pip-svg__wire" />
              <line x1="86" y1="64" x2="86" y2="84" className="pip-svg__wire" />
              <line x1="186" y1="32" x2="186" y2="54" className="pip-svg__wire" />
              <line x1="28" y1="62" x2="86" y2="84" className="pip-svg__wire" />
              <line x1="86" y1="84" x2="186" y2="54" className="pip-svg__wire" />
            </svg>
          </div>
          <div className="pip-caption">
            <div className="pip-caption__main">
              <span>Baseline FFD</span>
              <span className="mono">{baselineFillPct}%</span>
            </div>
            <div className="pip-caption__sub">
              {compareMode
                ? 'Comparing 2 Trucks vs 1 Truck'
                : strandedCount > 0
                  ? `${strandedCount} Stranded · Click to Compare 3D`
                  : '0 Stranded · Click to Compare 3D'}
            </div>
          </div>
        </button>
      ) : (
        <div className="cog-panel" role="region" aria-label="2D top-down center of gravity balance">
          <svg
            viewBox="0 0 208 92"
            className="cog-svg"
            role="img"
            aria-label={`Center of gravity at ${cogLPct} percent length and ${cogWPct} percent width, ${cogPass ? 'inside safe axle window' : 'outside safe window'}`}
          >
            {/* Outer container top-down outline */}
            <rect
              x={rectX}
              y={rectY}
              width={rectW}
              height={rectH}
              rx={3}
              className="cog-svg__frame"
            />
            {/* Subtle structural rib ticks */}
            {[0.2, 0.4, 0.6, 0.8].map((r) => (
              <line
                key={r}
                x1={rectX + r * rectW}
                y1={rectY}
                x2={rectX + r * rectW}
                y2={rectY + rectH}
                className="cog-svg__rib"
              />
            ))}
            {/* Dashed Safe CoG Envelope (L 40-60%, W 35-65%) */}
            <rect
              x={safeX}
              y={safeY}
              width={safeW}
              height={safeH}
              rx={2}
              className="cog-svg__safe"
            />
            {/* Live CoG Reticle Dot */}
            <circle
              cx={dotX}
              cy={dotY}
              r={4.2}
              className={cogPass ? 'cog-svg__dot cog-svg__dot--pass' : 'cog-svg__dot cog-svg__dot--fail'}
            />
            <text x={rectX + rectW * 0.5} y={12} textAnchor="middle" className="cog-svg__bounds">
              L 40-60% / W 35-65%
            </text>
          </svg>
          <div className="cog-readout">
            <span className="mono">
              {cogLPct}% / {cogWPct}%
            </span>
            <span className={cogPass ? 'cog-status cog-status--pass' : 'cog-status cog-status--fail'}>
              {cogPass ? 'Pass' : 'Check'}
            </span>
          </div>
        </div>
      )}
    </aside>
  );
};
