import React from 'react';
import type { AnalyzedTrack } from '../types/audio';

interface AcousticRadarProps {
  tracks: AnalyzedTrack[];
  hiddenTrackIds: Set<string>;
}

const AXES: Array<{ key: keyof AnalyzedTrack['metrics']['radar']; label: string }> = [
  { key: 'vocalPocket', label: 'Miejsce wokal' },
  { key: 'paMonoSafety', label: 'Mono / PA' },
  { key: 'clarity', label: 'Góra PA' },
  { key: 'rhythmPunch', label: 'Puls rytmu' },
  { key: 'headroom', label: 'Headroom' },
  { key: 'bandwidth', label: 'Pasmo' },
];

export const AcousticRadar: React.FC<AcousticRadarProps> = ({ tracks, hiddenTrackIds }) => {
  const size = 280;
  const cx = size / 2;
  const cy = size / 2;
  const radius = 88;
  const levels = [25, 50, 75, 100];

  const getPoint = (axisIndex: number, value: number) => {
    const angle = (Math.PI * 2 * axisIndex) / AXES.length - Math.PI / 2;
    const r = (value / 100) * radius;
    return {
      x: cx + r * Math.cos(angle),
      y: cy + r * Math.sin(angle),
    };
  };

  return (
    <section className="border border-slate-800 bg-[#111622] rounded-lg p-5 h-full flex flex-col justify-between">
      <div>
        <h2 className="text-base font-semibold text-slate-100 tracking-tight">
          Profil sceniczny i karaoke DSP
        </h2>
        <p className="text-xs text-slate-400 mt-0.5">
          Ocena przydatności pod śpiew na żywo oraz nagłośnienie PA (0–100).
        </p>
      </div>

      <div className="flex items-center justify-center my-2">
        <svg viewBox={`0 0 ${size} ${size}`} className="w-full max-w-[270px] h-auto overflow-visible">
          {levels.map((lvl) => {
            const pts = AXES.map((_, idx) => {
              const p = getPoint(idx, lvl);
              return `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
            }).join(' ');
            return (
              <polygon
                key={lvl}
                points={pts}
                fill="none"
                stroke="#1E293B"
                strokeWidth="1"
              />
            );
          })}

          {AXES.map((axis, idx) => {
            const end = getPoint(idx, 100);
            const labelPos = getPoint(idx, 123);
            return (
              <g key={axis.key}>
                <line
                  x1={cx}
                  y1={cy}
                  x2={end.x}
                  y2={end.y}
                  stroke="#1E293B"
                  strokeWidth="1"
                />
                <text
                  x={labelPos.x}
                  y={labelPos.y}
                  textAnchor="middle"
                  dominantBaseline="middle"
                  className="fill-slate-400 text-[10px] font-mono uppercase tracking-wider"
                >
                  {axis.label}
                </text>
              </g>
            );
          })}

          {tracks
            .filter((t) => !hiddenTrackIds.has(t.id))
            .map((track) => {
              const pts = AXES.map((axis, idx) => {
                const p = getPoint(idx, track.metrics.radar[axis.key]);
                return `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
              }).join(' ');
              return (
                <g key={track.id}>
                  <polygon
                    points={pts}
                    fill={track.color}
                    fillOpacity={0.14}
                    stroke={track.color}
                    strokeWidth={2}
                  />
                  {AXES.map((axis, idx) => {
                    const p = getPoint(idx, track.metrics.radar[axis.key]);
                    return (
                      <circle
                        key={`${track.id}-${axis.key}`}
                        cx={p.x}
                        cy={p.y}
                        r={3}
                        fill={track.color}
                      />
                    );
                  })}
                </g>
              );
            })}
        </svg>
      </div>

      <div className="space-y-2 border-t border-slate-800/80 pt-3">
        {tracks.map((t) => (
          <div key={t.id} className="flex items-center justify-between gap-3 text-xs">
            <span className="flex items-center gap-2 text-slate-300 truncate min-w-0">
              <span
                className="w-2.5 h-2.5 rounded-xs shrink-0"
                style={{ backgroundColor: t.color }}
              />
              <span className="truncate">{t.name}</span>
            </span>
            <span className="font-mono tabular-nums text-slate-400 shrink-0">
              {t.metrics.integratedLufs.toFixed(1)} LUFS ·{' '}
              <span className="font-semibold text-slate-100">{t.metrics.technicalScore}</span>
              <span className="text-slate-500">/100</span>
            </span>
          </div>
        ))}
      </div>
    </section>
  );
};
