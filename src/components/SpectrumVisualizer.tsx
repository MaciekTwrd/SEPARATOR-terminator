import React, { useEffect, useMemo, useRef, useState } from 'react';
import { LOG_FREQS } from '../lib/audioAnalyzer';
import type { AnalyzedTrack, ReferenceTrack } from '../types/audio';

interface SpectrumVisualizerProps {
  tracks: AnalyzedTrack[];
  referenceTrack: ReferenceTrack | null;
  hiddenTrackIds: Set<string>;
  onToggleTrackVisibility: (id: string) => void;
}

const FREQ_TICKS = [20, 50, 100, 250, 500, 1000, 2000, 5000, 10000, 20000];
const SPEC_FREQ_TICKS = [50, 150, 400, 800, 2000, 3500, 8000, 16000];
const DB_TICKS = [0, -18, -36, -54, -72, -90];
const DELTA_TICKS = [12, 6, 0, -6, -12, -18, -24];

function formatFreq(hz: number): string {
  return hz >= 1000 ? `${(hz / 1000).toFixed(hz % 1000 === 0 ? 0 : 1)} kHz` : `${hz} Hz`;
}

function formatTimeShort(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

/**
 * Maps dBFS [-90..0] to calibrated studio spectrogram RGB (Obsidian -> Cobalt -> Cyan -> Amber -> Bright Cream).
 */
function dbToSpectrogramColor(db: number): string {
  const norm = Math.max(0, Math.min(1, (db + 90) / 90));
  if (norm < 0.25) {
    const t = norm / 0.25;
    const r = Math.round(7 + t * 14);
    const g = Math.round(10 + t * 32);
    const b = Math.round(18 + t * 68);
    return `rgb(${r},${g},${b})`;
  }
  if (norm < 0.55) {
    const t = (norm - 0.25) / 0.3;
    const r = Math.round(21 - t * 15);
    const g = Math.round(42 + t * 140);
    const b = Math.round(86 + t * 126);
    return `rgb(${r},${g},${b})`;
  }
  if (norm < 0.82) {
    const t = (norm - 0.55) / 0.27;
    const r = Math.round(6 + t * 239);
    const g = Math.round(182 - t * 24);
    const b = Math.round(212 - t * 201);
    return `rgb(${r},${g},${b})`;
  }
  const t = (norm - 0.82) / 0.18;
  const r = Math.round(245 + t * 9);
  const g = Math.round(158 + t * 88);
  const b = Math.round(11 + t * 195);
  return `rgb(${r},${g},${b})`;
}

export const SpectrumVisualizer: React.FC<SpectrumVisualizerProps> = ({
  tracks,
  referenceTrack,
  hiddenTrackIds,
  onToggleTrackVisibility,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  const [viewMode, setViewMode] = useState<'spectrum' | 'delta' | 'spectrogram' | 'bands'>('spectrum');
  const [specTargetId, setSpecTargetId] = useState<string>(tracks[0]?.id ?? '');

  const [hoverInfo, setHoverInfo] = useState<{
    x: number;
    y: number;
    freqHz: number;
    values: Array<{ id: string; name: string; color: string; db: number }>;
  } | null>(null);

  const [specHover, setSpecHover] = useState<{
    timeSec: number;
    freqHz: number;
    db: number;
  } | null>(null);

  const specCandidates = useMemo(() => {
    const items: Array<{ id: string; name: string; color: string; metrics: AnalyzedTrack['metrics'] }> = [];
    if (referenceTrack) {
      items.push({
        id: 'ref',
        name: `Oryginał: ${referenceTrack.name}`,
        color: '#E2E8F0',
        metrics: referenceTrack.metrics,
      });
    }
    for (const t of tracks) {
      items.push({
        id: t.id,
        name: t.name,
        color: t.color,
        metrics: t.metrics,
      });
    }
    return items;
  }, [tracks, referenceTrack]);

  useEffect(() => {
    if (!referenceTrack && viewMode === 'delta') {
      setViewMode('spectrum');
    }
  }, [referenceTrack, viewMode]);

  useEffect(() => {
    if (specCandidates.length > 0 && !specCandidates.some((c) => c.id === specTargetId)) {
      setSpecTargetId(tracks[0]?.id ?? specCandidates[0].id);
    }
  }, [specCandidates, specTargetId, tracks]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    setContainerWidth(el.clientWidth);
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setContainerWidth(Math.floor(entry.contentRect.width));
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [viewMode]);

  const activeSpecTarget =
    specCandidates.find((c) => c.id === specTargetId) ?? specCandidates[0] ?? null;

  useEffect(() => {
    if (viewMode === 'bands') return;
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    const dpr = window.devicePixelRatio || 1;
    const width = containerWidth || container.clientWidth;
    if (width <= 0) return;
    const height = 320;
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.scale(dpr, dpr);

    const padLeft = 46;
    const padRight = 18;
    const padTop = 18;
    const padBottom = 30;
    const plotW = Math.max(100, width - padLeft - padRight);
    const plotH = Math.max(100, height - padTop - padBottom);

    ctx.fillStyle = '#0D121B';
    ctx.fillRect(0, 0, width, height);

    if (viewMode === 'spectrogram' && activeSpecTarget) {
      const { frames, bins, dataDb } = activeSpecTarget.metrics.spectrogram;
      const cellW = plotW / frames;
      const cellH = plotH / bins;

      for (let f = 0; f < frames; f++) {
        const x = padLeft + f * cellW;
        for (let b = 0; b < bins; b++) {
          const db = dataDb[f * bins + b];
          // Bin 0 = lowest freq (bottom), Bin bins-1 = highest freq (top)
          const y = padTop + plotH - (b + 1) * cellH;
          ctx.fillStyle = dbToSpectrogramColor(db);
          ctx.fillRect(x, y, Math.ceil(cellW) + 0.5, Math.ceil(cellH) + 0.5);
        }
      }

      // Vocal frequency band overlay lines (800 Hz - 3500 Hz)
      const minLog = Math.log10(40);
      const maxLog = Math.log10(18000);
      const specFreqToY = (hz: number) =>
        padTop + plotH - ((Math.log10(hz) - minLog) / (maxLog - minLog)) * plotH;

      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.55)';
      ctx.lineWidth = 1;
      for (const vocHz of [800, 3500]) {
        const vy = Math.round(specFreqToY(vocHz)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(padLeft, vy);
        ctx.lineTo(padLeft + plotW, vy);
        ctx.stroke();
      }
      ctx.restore();

      // Axes & Ticks
      ctx.font = '10px "IBM Plex Mono", monospace';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#94A3B8';
      for (const hz of SPEC_FREQ_TICKS) {
        const y = Math.round(specFreqToY(hz)) + 0.5;
        ctx.fillText(hz >= 1000 ? `${hz / 1000}k` : `${hz}`, padLeft - 6, y);
      }

      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      const dur = activeSpecTarget.metrics.durationSec;
      for (let tStep = 0; tStep <= 5; tStep++) {
        const x = padLeft + (tStep / 5) * plotW;
        ctx.fillStyle = '#94A3B8';
        ctx.fillText(formatTimeShort((tStep / 5) * dur), x, padTop + plotH + 8);
      }

      ctx.textAlign = 'left';
      ctx.fillStyle = 'rgba(245, 158, 11, 0.85)';
      ctx.fillText('Pasmo wokalu (0.8–3.5 kHz)', padLeft + 8, specFreqToY(3500) - 12);
      return;
    }

    const minLog = Math.log10(20);
    const maxLog = Math.log10(20000);
    const isDelta = viewMode === 'delta';
    const minDb = isDelta ? -24 : -96;
    const maxDb = isDelta ? 12 : 0;

    const freqToX = (hz: number) =>
      padLeft + ((Math.log10(Math.max(20, Math.min(20000, hz))) - minLog) / (maxLog - minLog)) * plotW;
    const dbToY = (db: number) =>
      padTop + ((maxDb - Math.max(minDb, Math.min(maxDb, db))) / (maxDb - minDb)) * plotH;

    ctx.fillStyle = 'rgba(245, 158, 11, 0.045)';
    const xVocStart = freqToX(800);
    const xVocEnd = freqToX(3500);
    ctx.fillRect(xVocStart, padTop, xVocEnd - xVocStart, plotH);

    ctx.fillStyle = 'rgba(6, 182, 212, 0.03)';
    const xAirStart = freqToX(6000);
    const xAirEnd = freqToX(16000);
    ctx.fillRect(xAirStart, padTop, xAirEnd - xAirStart, plotH);

    ctx.lineWidth = 1;
    ctx.font = '11px "IBM Plex Mono", monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';

    const yTicks = isDelta ? DELTA_TICKS : DB_TICKS;
    for (const db of yTicks) {
      const y = Math.round(dbToY(db)) + 0.5;
      ctx.strokeStyle = db === 0 ? '#475569' : '#1E293B';
      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(width - padRight, y);
      ctx.stroke();

      ctx.fillStyle = '#64748B';
      ctx.fillText(isDelta && db > 0 ? `+${db}` : `${db}`, padLeft - 8, y);
    }

    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (const hz of FREQ_TICKS) {
      const x = Math.round(freqToX(hz)) + 0.5;
      ctx.strokeStyle = '#1E293B';
      ctx.beginPath();
      ctx.moveTo(x, padTop);
      ctx.lineTo(x, padTop + plotH);
      ctx.stroke();

      ctx.fillStyle = '#64748B';
      ctx.fillText(hz >= 1000 ? `${hz / 1000}k` : `${hz}`, x, padTop + plotH + 8);
    }

    ctx.font = '10px "IBM Plex Mono", monospace';
    ctx.fillStyle = 'rgba(245, 158, 11, 0.72)';
    ctx.fillText('Pasmo wokalu / mikrofonu (0.8–3.5 kHz)', (xVocStart + xVocEnd) / 2, padTop + 6);
    ctx.fillStyle = 'rgba(6, 182, 212, 0.65)';
    ctx.fillText('Góra PA (6–16 kHz)', (xAirStart + xAirEnd) / 2, padTop + 6);

    if (!isDelta && referenceTrack) {
      ctx.save();
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = '#E2E8F0';
      ctx.globalAlpha = 0.65;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      for (let i = 0; i < LOG_FREQS.length; i++) {
        const x = freqToX(LOG_FREQS[i]);
        const y = dbToY(referenceTrack.metrics.logSpectrumDb[i]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.restore();
    }

    for (const track of tracks) {
      if (hiddenTrackIds.has(track.id)) continue;
      const curve = isDelta
        ? track.referenceComparison?.deltaSpectrumDb ?? track.metrics.logSpectrumDb.map(() => 0)
        : track.metrics.logSpectrumDb;
      ctx.strokeStyle = track.color;
      ctx.lineWidth = 2;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      for (let i = 0; i < LOG_FREQS.length; i++) {
        const x = freqToX(LOG_FREQS[i]);
        const y = dbToY(curve[i]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();

      if (!isDelta) {
        const bwX = freqToX(track.metrics.effectiveBandwidthHz);
        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = track.color;
        ctx.globalAlpha = 0.5;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(bwX, padTop + 20);
        ctx.lineTo(bwX, padTop + plotH);
        ctx.stroke();
        ctx.restore();
      }
    }

    if (hoverInfo) {
      const cx = Math.round(hoverInfo.x) + 0.5;
      ctx.strokeStyle = '#94A3B8';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(cx, padTop);
      ctx.lineTo(cx, padTop + plotH);
      ctx.stroke();
      ctx.setLineDash([]);

      for (const item of hoverInfo.values) {
        const py = dbToY(item.db);
        ctx.fillStyle = item.color;
        ctx.beginPath();
        ctx.arc(hoverInfo.x, py, 3.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }, [tracks, referenceTrack, hiddenTrackIds, hoverInfo, viewMode, containerWidth, activeSpecTarget]);

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas || tracks.length === 0) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    const padLeft = 46;
    const padRight = 18;
    const padTop = 18;
    const padBottom = 30;
    const plotW = Math.max(100, rect.width - padLeft - padRight);
    const plotH = Math.max(100, rect.height - padTop - padBottom);

    if (x < padLeft || x > rect.width - padRight || y < padTop || y > padTop + plotH) {
      setHoverInfo(null);
      setSpecHover(null);
      return;
    }

    if (viewMode === 'spectrogram' && activeSpecTarget) {
      const { frames, bins, freqBinsHz, dataDb } = activeSpecTarget.metrics.spectrogram;
      const xRatio = (x - padLeft) / plotW;
      const yRatio = 1 - (y - padTop) / plotH;
      const fIdx = Math.min(frames - 1, Math.max(0, Math.floor(xRatio * frames)));
      const bIdx = Math.min(bins - 1, Math.max(0, Math.floor(yRatio * bins)));
      setSpecHover({
        timeSec: xRatio * activeSpecTarget.metrics.durationSec,
        freqHz: freqBinsHz[bIdx] ?? 1000,
        db: dataDb[fIdx * bins + bIdx] ?? -90,
      });
      setHoverInfo(null);
      return;
    }

    setSpecHover(null);
    const ratio = (x - padLeft) / plotW;
    const minLog = Math.log10(20);
    const maxLog = Math.log10(20000);
    const freqHz = Math.pow(10, minLog + ratio * (maxLog - minLog));
    const idx = Math.min(
      LOG_FREQS.length - 1,
      Math.max(0, Math.round(ratio * (LOG_FREQS.length - 1)))
    );

    const isDelta = viewMode === 'delta';
    const values = tracks
      .filter((t) => !hiddenTrackIds.has(t.id))
      .map((t) => ({
        id: t.id,
        name: t.name,
        color: t.color,
        db: isDelta
          ? t.referenceComparison?.deltaSpectrumDb[idx] ?? 0
          : t.metrics.logSpectrumDb[idx],
      }));

    if (!isDelta && referenceTrack) {
      values.unshift({
        id: 'ref',
        name: 'Oryginał (Ref.)',
        color: '#E2E8F0',
        db: referenceTrack.metrics.logSpectrumDb[idx],
      });
    }

    setHoverInfo({ x, y, freqHz, values });
  };

  return (
    <section
      id="widmo"
      className="border border-slate-800 bg-[#111622] rounded-lg p-5 h-full flex flex-col justify-between"
    >
      <div>
        <div className="flex flex-wrap items-center justify-between gap-4 mb-4">
          <div>
            <h2 className="text-base font-semibold text-slate-100 tracking-tight">
              Analiza widmowa i spektrogram 2D (20 Hz – 20 kHz)
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              {viewMode === 'delta'
                ? 'Różnica względem Oryginału (Δ dB): głębokie dołki w 0.8–3.5 kHz pokazują siłę tłumienia wokalu.'
                : viewMode === 'spectrogram'
                  ? 'Rozkład energii w czasie — wykrywa ogony pogłosu wokalnego, wycięcia pasma oraz artefakty HF.'
                  : 'Kontrola przestrzeni pod mikrofon (0.8–3.5 kHz), góry PA (6–16 kHz) i obcięcia pasma.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1 p-1 bg-[#0B0E14] border border-slate-800 rounded-md">
            <button
              type="button"
              onClick={() => setViewMode('spectrum')}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                viewMode === 'spectrum'
                  ? 'bg-slate-800 text-cyan-300'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Krzywa FFT
            </button>
            {referenceTrack && (
              <button
                type="button"
                onClick={() => setViewMode('delta')}
                className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  viewMode === 'delta'
                    ? 'bg-slate-800 text-cyan-300'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Różnica Δ dB
              </button>
            )}
            <button
              type="button"
              onClick={() => setViewMode('spectrogram')}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                viewMode === 'spectrogram'
                  ? 'bg-slate-800 text-cyan-300'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Spektrogram
            </button>
            <button
              type="button"
              onClick={() => setViewMode('bands')}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                viewMode === 'bands'
                  ? 'bg-slate-800 text-cyan-300'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              6 Pasm
            </button>
          </div>
        </div>

        {/* Legend / Selector bar */}
        {viewMode === 'spectrogram' ? (
          <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
            <div className="flex flex-wrap items-center gap-2">
              {specCandidates.map((cand) => {
                const isSelected = activeSpecTarget?.id === cand.id;
                return (
                  <button
                    key={cand.id}
                    type="button"
                    onClick={() => setSpecTargetId(cand.id)}
                    className={`flex items-center gap-2 px-2.5 py-1.5 text-xs border rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      isSelected
                        ? 'border-cyan-500/60 bg-[#0D1624] text-slate-100'
                        : 'border-slate-800 bg-[#0D121B] text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <span
                      className="w-2.5 h-2.5 rounded-xs shrink-0"
                      style={{ backgroundColor: cand.color }}
                      aria-hidden="true"
                    />
                    <span className="max-w-[160px] truncate">{cand.name}</span>
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-2 text-[11px] font-mono text-slate-400 shrink-0">
              <span>-90 dB</span>
              <div
                className="w-24 h-2 rounded-xs border border-slate-800"
                style={{
                  background:
                    'linear-gradient(90deg, #070A12 0%, #152A56 28%, #06B6D4 58%, #F59E0B 84%, #FEF3C7 100%)',
                }}
              />
              <span>0 dB</span>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2.5 mb-4">
            {referenceTrack && viewMode === 'spectrum' && (
              <div className="flex items-center gap-2 px-2.5 py-1.5 text-xs border border-slate-700/70 bg-[#0D121B] text-slate-200 rounded whitespace-nowrap shrink-0">
                <span className="w-3 border-t-2 border-dashed border-slate-200 shrink-0" />
                <span>Oryginał (Ref.)</span>
              </div>
            )}

            {tracks.map((track) => {
              const isHidden = hiddenTrackIds.has(track.id);
              return (
                <button
                  key={track.id}
                  type="button"
                  onClick={() => onToggleTrackVisibility(track.id)}
                  className={`flex items-center gap-2 px-2.5 py-1.5 text-xs border rounded transition-opacity whitespace-nowrap shrink-0 cursor-pointer ${
                    isHidden
                      ? 'border-slate-800 bg-transparent text-slate-500 opacity-50'
                      : 'border-slate-700 bg-[#0D121B] text-slate-200'
                  }`}
                >
                  <span
                    className="w-2.5 h-2.5 rounded-xs shrink-0"
                    style={{ backgroundColor: track.color }}
                    aria-hidden="true"
                  />
                  <span className="max-w-[170px] truncate">{track.name}</span>
                  <span className="font-mono tabular-nums text-slate-400">
                    {(track.metrics.effectiveBandwidthHz / 1000).toFixed(1)} kHz
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {viewMode !== 'bands' ? (
        <div ref={containerRef} className="relative w-full">
          <canvas
            ref={canvasRef}
            onMouseMove={handleMouseMove}
            onMouseLeave={() => {
              setHoverInfo(null);
              setSpecHover(null);
            }}
            className="w-full h-[320px] rounded border border-slate-800/80 cursor-crosshair block"
          />
          {hoverInfo && viewMode !== 'spectrogram' && (
            <div className="absolute top-3 right-4 bg-[#0B0E14]/95 border border-slate-700 rounded px-3 py-2 pointer-events-none">
              <div className="font-mono tabular-nums text-xs font-semibold text-slate-200 mb-1">
                {formatFreq(Math.round(hoverInfo.freqHz))}
              </div>
              <div className="space-y-0.5">
                {hoverInfo.values.map((v) => (
                  <div
                    key={v.id}
                    className="flex items-center justify-between gap-4 text-xs font-mono tabular-nums"
                  >
                    <span className="flex items-center gap-1.5 text-slate-300 max-w-[140px] truncate">
                      <span
                        className="w-2 h-2 rounded-xs shrink-0"
                        style={{ backgroundColor: v.color }}
                      />
                      {v.name}
                    </span>
                    <span className="text-slate-100">
                      {viewMode === 'delta' && v.db > 0 ? `+${v.db.toFixed(1)}` : v.db.toFixed(1)}{' '}
                      dB
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {specHover && viewMode === 'spectrogram' && (
            <div className="absolute top-3 right-4 bg-[#0B0E14]/95 border border-slate-700 rounded px-3 py-2 pointer-events-none font-mono tabular-nums text-xs space-y-0.5">
              <div className="text-slate-200 font-semibold">
                {formatTimeShort(specHover.timeSec)} · {formatFreq(Math.round(specHover.freqHz))}
              </div>
              <div className="text-cyan-300">Poziom: {specHover.db.toFixed(1)} dBFS</div>
            </div>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 pt-1">
          {tracks[0]?.metrics.bands.map((bandDef, bIdx) => (
            <div key={bandDef.id} className="border border-slate-800 bg-[#0D121B] rounded p-3.5">
              <div className="flex items-baseline justify-between mb-2.5">
                <span className="text-xs font-semibold text-slate-200">{bandDef.label}</span>
                <span className="text-xs font-mono text-slate-400">{bandDef.rangeLabel}</span>
              </div>
              <div className="space-y-2">
                {tracks
                  .filter((t) => !hiddenTrackIds.has(t.id))
                  .map((t) => {
                    const b = t.metrics.bands[bIdx];
                    const widthPct = Math.min(100, Math.max(2, b.relativePct * 1.8));
                    return (
                      <div key={t.id} className="space-y-1">
                        <div className="flex items-center justify-between text-xs font-mono tabular-nums">
                          <span className="text-slate-300 truncate max-w-[140px]">{t.name}</span>
                          <span className="text-slate-400">
                            {b.db.toFixed(1)} dB · {b.relativePct.toFixed(1)}%
                          </span>
                        </div>
                        <div className="w-full h-1.5 bg-slate-800 rounded-xs overflow-hidden">
                          <div
                            className="h-full transition-all duration-200"
                            style={{ width: `${widthPct}%`, backgroundColor: t.color }}
                          />
                        </div>
                      </div>
                    );
                  })}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
};
