import React, { useEffect } from 'react';
import { Headphones, Pause, Play, X } from 'lucide-react';
import { getActiveLrcIndex } from '../lib/lrcParser';
import type { AnalyzedTrack, LrcLine, ReferenceTrack } from '../types/audio';

interface LrcRehearsalOverlayProps {
  isOpen: boolean;
  onClose: () => void;
  lrcLines: LrcLine[];
  currentTime: number;
  durationSec: number;
  isPlaying: boolean;
  onTogglePlay: () => void;
  onSeek: (sec: number) => void;
  tracks: AnalyzedTrack[];
  referenceTrack: ReferenceTrack | null;
  activeSlotId: string; // 'ref' or track.id
  onSelectSlot: (id: string) => void;
  monoPreview: boolean;
  onToggleMono: () => void;
}

function formatTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

export const LrcRehearsalOverlay: React.FC<LrcRehearsalOverlayProps> = ({
  isOpen,
  onClose,
  lrcLines,
  currentTime,
  durationSec,
  isPlaying,
  onTogglePlay,
  onSeek,
  tracks,
  referenceTrack,
  activeSlotId,
  onSelectSlot,
  monoPreview,
  onToggleMono,
}) => {
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const activeTrack =
    activeSlotId === 'ref' && referenceTrack
      ? referenceTrack
      : tracks.find((t) => t.id === activeSlotId) ?? tracks[0];

  const bpm = activeTrack?.metrics.bpm ?? 120;
  const musicalKey = activeTrack?.metrics.musicalKey ?? 'C-dur';
  const camelotKey = activeTrack?.metrics.camelotKey ?? '8B';
  const lufs = activeTrack?.metrics.integratedLufs ?? -14;

  const beatPeriodSec = 60 / Math.max(60, bpm);
  const beatPhase = (currentTime % beatPeriodSec) / beatPeriodSec;
  const beatIntensity = isPlaying ? Math.max(0.15, Math.pow(1 - beatPhase, 2.2)) : 0.15;
  const beatNumber = (Math.floor(currentTime / beatPeriodSec) % 4) + 1;

  const activeIdx = getActiveLrcIndex(lrcLines, currentTime);
  const introWaitSec =
    activeIdx === -1 && lrcLines.length > 0 ? Math.max(0, lrcLines[0].timeSec - currentTime) : 0;

  return (
    <div className="fixed inset-0 z-50 bg-[#07090E] text-slate-100 flex flex-col">
      {/* Top Stage Header */}
      <div className="border-b border-slate-800 px-6 py-4 flex flex-wrap items-center justify-between gap-4 bg-[#0B0E14]">
        <div className="flex flex-wrap items-center gap-4 min-w-0">
          <span className="text-sm font-semibold text-slate-100 truncate max-w-[240px]">
            {activeTrack?.name ?? 'Tryb próby karaoke'}
          </span>
          <span className="text-xs font-mono tabular-nums text-slate-400">
            {bpm} BPM · {musicalKey} ({camelotKey}) · {lufs.toFixed(1)} LUFS
          </span>

          {/* Beat Accent Meter */}
          <div className="flex items-center gap-1.5 font-mono tabular-nums text-xs">
            {[1, 2, 3, 4].map((step) => (
              <span
                key={step}
                className="w-5 h-5 rounded flex items-center justify-center border text-[11px] transition-transform duration-75"
                style={{
                  borderColor: isPlaying && beatNumber === step ? '#06B6D4' : '#1E293B',
                  backgroundColor:
                    isPlaying && beatNumber === step
                      ? `rgba(6, 182, 212, ${step === 1 ? 0.35 : 0.18})`
                      : '#111622',
                  color: isPlaying && beatNumber === step ? '#67E8F9' : '#64748B',
                  transform:
                    isPlaying && beatNumber === step
                      ? `scale(${1 + beatIntensity * 0.08})`
                      : 'scale(1)',
                }}
              >
                {step}
              </span>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {referenceTrack && (
            <button
              type="button"
              onClick={() => onSelectSlot('ref')}
              className={`px-3 py-1.5 text-xs font-medium rounded border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                activeSlotId === 'ref'
                  ? 'border-slate-200 bg-slate-200 text-slate-950'
                  : 'border-slate-700 bg-[#111622] text-slate-300 hover:text-white'
              }`}
            >
              0. Oryginał
            </button>
          )}
          {tracks.map((t, idx) => (
            <button
              key={t.id}
              type="button"
              onClick={() => onSelectSlot(t.id)}
              className={`px-3 py-1.5 text-xs font-medium rounded border transition-colors whitespace-nowrap shrink-0 cursor-pointer flex items-center gap-1.5 ${
                activeSlotId === t.id
                  ? 'border-cyan-400 bg-cyan-500/20 text-cyan-200'
                  : 'border-slate-700 bg-[#111622] text-slate-300 hover:text-white'
              }`}
            >
              <span className="font-mono text-slate-400">{idx + 1}.</span>
              <span className="max-w-[130px] truncate">{t.name}</span>
            </button>
          ))}

          <button
            type="button"
            onClick={onToggleMono}
            className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              monoPreview
                ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-300'
                : 'border-slate-700 bg-[#111622] text-slate-400 hover:text-slate-200'
            }`}
          >
            <Headphones className="w-3.5 h-3.5" />
            <span>Mono PA</span>
          </button>

          <button
            type="button"
            onClick={onClose}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded border border-slate-700 bg-[#111622] text-slate-200 hover:border-slate-500 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
            <span>Zamknij</span>
          </button>
        </div>
      </div>

      {/* Main Lyrics Stage */}
      <div className="flex-1 overflow-y-auto px-6 py-10 flex flex-col items-center justify-center">
        {lrcLines.length === 0 ? (
          <div className="text-center max-w-md space-y-2">
            <div className="text-lg font-semibold text-slate-200">Brak wczytanego tekstu LRC</div>
            <p className="text-sm text-slate-400">
              Wgraj plik .lrc lub wklej tekst ze znacznikami czasu w sekcji odtwarzacza A/B, aby wyświetlić zsynchronizowane napisy sceniczne.
            </p>
          </div>
        ) : (
          <div className="max-w-4xl w-full space-y-5 text-center">
            {introWaitSec > 0.4 && (
              <div className="font-mono tabular-nums text-xs text-cyan-400">
                Pierwszy wers za {introWaitSec.toFixed(1)} s
              </div>
            )}
            {lrcLines.map((line, i) => {
              const distance = activeIdx === -1 ? i : i - activeIdx;
              if (distance < -2 || distance > 4) return null;
              const isActive = i === activeIdx;
              const isPast = activeIdx !== -1 && i < activeIdx;
              return (
                <button
                  key={`${line.timeSec}-${i}`}
                  type="button"
                  onClick={() => onSeek(line.timeSec)}
                  className={`block w-full text-center transition-all duration-150 cursor-pointer ${
                    isActive
                      ? 'text-cyan-300 font-semibold text-3xl sm:text-5xl leading-tight'
                      : isPast
                        ? 'text-slate-600 text-xl sm:text-2xl'
                        : 'text-slate-300 text-xl sm:text-2xl hover:text-slate-100'
                  }`}
                  style={{ textWrap: 'balance' }}
                >
                  {line.text}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Bottom Transport */}
      <div className="border-t border-slate-800 px-6 py-4 bg-[#0B0E14] flex flex-wrap items-center gap-4">
        <button
          type="button"
          onClick={onTogglePlay}
          aria-label={isPlaying ? 'Pauza' : 'Odtwórz'}
          className="w-11 h-11 rounded bg-cyan-500 hover:bg-cyan-400 text-slate-950 flex items-center justify-center shrink-0 transition-colors cursor-pointer"
        >
          {isPlaying ? <Pause className="w-5 h-5" /> : <Play className="w-5 h-5 ml-0.5" />}
        </button>

        <input
          type="range"
          min={0}
          max={Math.max(1, durationSec)}
          step={0.1}
          value={Math.min(durationSec, currentTime)}
          onChange={(e) => onSeek(Number(e.target.value))}
          aria-label="Pozycja próby"
          className="flex-1 min-w-[180px] accent-cyan-400 cursor-pointer"
        />

        <span className="font-mono tabular-nums text-xs text-slate-300 shrink-0">
          {formatTime(currentTime)} / {formatTime(durationSec)}
        </span>

        <span className="hidden md:inline text-xs font-mono text-slate-500 shrink-0">
          Spacja: Play/Pauza · 0–6: Ścieżki · Esc: Wyjście
        </span>
      </div>
    </div>
  );
};
