import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Clock, Headphones, Maximize2, Pause, Play, Repeat, Upload, Volume2 } from 'lucide-react';
import { DEMO_LRC_TEXT, getActiveLrcIndex, parseLrc } from '../lib/lrcParser';
import type { AnalyzedTrack, ReferenceTrack } from '../types/audio';
import { LrcRehearsalOverlay } from './LrcRehearsalOverlay';

interface AbPlayerDeckProps {
  tracks: AnalyzedTrack[];
  referenceTrack: ReferenceTrack | null;
  activeTrackId: string;
  onSelectTrack: (id: string) => void;
  lrcText: string;
  onChangeLrcText: (text: string) => void;
}

function formatTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

export const AbPlayerDeck: React.FC<AbPlayerDeckProps> = ({
  tracks,
  referenceTrack,
  activeTrackId,
  onSelectTrack,
  lrcText,
  onChangeLrcText,
}) => {
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [livePeakDb, setLivePeakDb] = useState<number>(-96);
  const [loudnessMatch, setLoudnessMatch] = useState(true);
  const [monoPreview, setMonoPreview] = useState(false);
  const [alignOffset, setAlignOffset] = useState(true);
  const [loopExcerpt, setLoopExcerpt] = useState(false);
  const [showLrcEditor, setShowLrcEditor] = useState(false);
  const [fullscreenLrc, setFullscreenLrc] = useState(false);

  const lrcFileInputRef = useRef<HTMLInputElement | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const stereoGainRef = useRef<GainNode | null>(null);
  const monoGainRef = useRef<GainNode | null>(null);
  const inputBusRef = useRef<GainNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const analyserBufRef = useRef<Float32Array<ArrayBuffer> | null>(null);

  const sourcesRef = useRef<Map<string, { source: AudioBufferSourceNode; gain: GainNode }>>(
    new Map()
  );
  const startWallTimeRef = useRef<number>(0);
  const offsetRef = useRef<number>(0);
  const rafRef = useRef<number | null>(null);
  const playSeqRef = useRef<number>(0);

  const playableEntries = useMemo(() => {
    const list: Array<{
      slotId: string;
      name: string;
      color: string;
      buffer: AudioBuffer;
      metrics: AnalyzedTrack['metrics'];
      excerptStartSec: number;
      excerptEndSec: number;
      offsetSec: number;
    }> = [];
    if (referenceTrack) {
      list.push({
        slotId: 'ref',
        name: referenceTrack.name,
        color: '#E2E8F0',
        buffer: referenceTrack.buffer,
        metrics: referenceTrack.metrics,
        excerptStartSec: referenceTrack.excerptStartSec,
        excerptEndSec: referenceTrack.excerptEndSec,
        offsetSec: 0,
      });
    }
    for (const t of tracks) {
      list.push({
        slotId: t.id,
        name: t.name,
        color: t.color,
        buffer: t.buffer,
        metrics: t.metrics,
        excerptStartSec: t.excerptStartSec,
        excerptEndSec: t.excerptEndSec,
        offsetSec: referenceTrack && t.referenceComparison ? t.referenceComparison.offsetMs / 1000 : 0,
      });
    }
    return list;
  }, [tracks, referenceTrack]);

  const entriesRef = useRef(playableEntries);
  entriesRef.current = playableEntries;
  const activeIdRef = useRef(activeTrackId);
  activeIdRef.current = activeTrackId;
  const loopExcerptRef = useRef(loopExcerpt);
  loopExcerptRef.current = loopExcerpt;
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;
  const alignOffsetRef = useRef(alignOffset);
  alignOffsetRef.current = alignOffset;

  const activeEntry =
    playableEntries.find((e) => e.slotId === activeTrackId) ?? playableEntries[0];
  const maxDuration = Math.max(...playableEntries.map((e) => e.metrics.durationSec), 1);

  // Match loudness perceptually by LUFS (ITU-R BS.1770) rather than raw RMS
  const nonSilentLufs = playableEntries
    .map((e) => e.metrics.integratedLufs)
    .filter((lufs) => lufs > -55);
  const targetLufs = nonSilentLufs.length > 0 ? Math.min(...nonSilentLufs) : -16;

  const getSlotGainValue = useCallback(
    (lufs: number, isSelected: boolean): number => {
      if (!isSelected) return 0;
      if (!loudnessMatch) return 1;
      const diffDb = targetLufs - lufs;
      const linear = Math.pow(10, diffDb / 20);
      return Math.max(0.05, Math.min(1.45, linear));
    },
    [loudnessMatch, targetLufs]
  );

  const stopAllSources = useCallback(() => {
    for (const entry of sourcesRef.current.values()) {
      try {
        entry.source.stop();
        entry.source.disconnect();
        entry.gain.disconnect();
      } catch {
        // Already stopped
      }
    }
    sourcesRef.current.clear();
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  /**
   * Builds a true parallel Stereo / Mono-Sum routing graph inside AudioContext:
   * inputBus -> stereoGain -> outBus -> analyser -> destination
   * inputBus -> ChannelSplitter(2) -> 0.5*(L+R) -> monoGain -> outBus
   */
  const ensureAudioGraph = useCallback((ctx: AudioContext, mono: boolean) => {
    if (!inputBusRef.current) {
      const inputBus = ctx.createGain();
      const outBus = ctx.createGain();
      const stereoGain = ctx.createGain();
      const monoGain = ctx.createGain();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;

      // Stereo branch
      inputBus.connect(stereoGain);
      stereoGain.connect(outBus);

      // True mono sum branch (0.5*L + 0.5*R duplicated identically to L & R)
      const splitter = ctx.createChannelSplitter(2);
      const sumL = ctx.createGain();
      const sumR = ctx.createGain();
      sumL.gain.value = 0.5;
      sumR.gain.value = 0.5;
      const monoMerger = ctx.createChannelMerger(2);

      inputBus.connect(splitter);
      splitter.connect(sumL, 0);
      splitter.connect(sumR, 1);
      sumL.connect(monoMerger, 0, 0);
      sumR.connect(monoMerger, 0, 0);
      sumL.connect(monoMerger, 0, 1);
      sumR.connect(monoMerger, 0, 1);
      monoMerger.connect(monoGain);
      monoGain.connect(outBus);

      outBus.connect(analyser);
      analyser.connect(ctx.destination);

      inputBusRef.current = inputBus;
      stereoGainRef.current = stereoGain;
      monoGainRef.current = monoGain;
      analyserRef.current = analyser;
      analyserBufRef.current = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));
    }

    const now = ctx.currentTime;
    stereoGainRef.current?.gain.setTargetAtTime(mono ? 0 : 1, now, 0.01);
    monoGainRef.current?.gain.setTargetAtTime(mono ? 1 : 0, now, 0.01);
    return inputBusRef.current;
  }, []);

  const startPlaybackAt = useCallback(
    async (offsetSec: number) => {
      const seq = ++playSeqRef.current;
      stopAllSources();
      const currentEntries = entriesRef.current;
      if (currentEntries.length === 0) return;

      if (!audioCtxRef.current) {
        audioCtxRef.current = new AudioContext();
      }
      const ctx = audioCtxRef.current;
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }

      // Abort if another start/pause happened during await
      if (seq !== playSeqRef.current) return;

      const bus = ensureAudioGraph(ctx, monoPreview);
      const maxDur = Math.max(...currentEntries.map((e) => e.metrics.durationSec), 1);
      const clampedOffset = Math.max(0, Math.min(offsetSec, maxDur - 0.05));
      offsetRef.current = clampedOffset;
      startWallTimeRef.current = ctx.currentTime;

      for (const entry of currentEntries) {
        const entryOffset = alignOffsetRef.current
          ? Math.max(0, clampedOffset - entry.offsetSec)
          : clampedOffset;
        if (entryOffset >= entry.buffer.duration) continue;

        const src = ctx.createBufferSource();
        src.buffer = entry.buffer;
        const gain = ctx.createGain();
        gain.gain.setValueAtTime(
          getSlotGainValue(entry.metrics.integratedLufs, entry.slotId === activeIdRef.current),
          ctx.currentTime
        );
        src.connect(gain);
        gain.connect(bus);
        src.start(0, entryOffset);
        sourcesRef.current.set(entry.slotId, { source: src, gain });
      }

      setIsPlaying(true);
    },
    [ensureAudioGraph, getSlotGainValue, monoPreview, stopAllSources]
  );

  const pausePlayback = useCallback(() => {
    playSeqRef.current += 1;
    if (audioCtxRef.current && isPlayingRef.current) {
      const elapsed = audioCtxRef.current.currentTime - startWallTimeRef.current;
      offsetRef.current = Math.min(maxDuration, offsetRef.current + elapsed);
      setCurrentTime(offsetRef.current);
    }
    stopAllSources();
    setLivePeakDb(-96);
    setIsPlaying(false);
  }, [maxDuration, stopAllSources]);

  useEffect(() => {
    if (audioCtxRef.current) {
      ensureAudioGraph(audioCtxRef.current, monoPreview);
    }
  }, [monoPreview, ensureAudioGraph]);

  useEffect(() => {
    const ctx = audioCtxRef.current;
    if (!ctx || !isPlaying) return;
    const now = ctx.currentTime;
    for (const entry of playableEntries) {
      const node = sourcesRef.current.get(entry.slotId);
      if (node) {
        const target = getSlotGainValue(
          entry.metrics.integratedLufs,
          entry.slotId === activeTrackId
        );
        node.gain.gain.setTargetAtTime(target, now, 0.015);
      }
    }
  }, [activeTrackId, loudnessMatch, playableEntries, isPlaying, getSlotGainValue]);

  useEffect(() => {
    if (!isPlaying) return;

    const tick = () => {
      const ctx = audioCtxRef.current;
      if (!ctx) return;
      const elapsed = ctx.currentTime - startWallTimeRef.current;
      const pos = offsetRef.current + elapsed;
      const currentEntries = entriesRef.current;
      const currentActive =
        currentEntries.find((e) => e.slotId === activeIdRef.current) ?? currentEntries[0];
      const maxDur = Math.max(...currentEntries.map((e) => e.metrics.durationSec), 1);

      // Update live peak meter from AnalyserNode
      if (analyserRef.current && analyserBufRef.current) {
        analyserRef.current.getFloatTimeDomainData(analyserBufRef.current);
        const buf = analyserBufRef.current;
        let peak = 0;
        for (let i = 0; i < buf.length; i += 2) {
          const a = Math.abs(buf[i]);
          if (a > peak) peak = a;
        }
        const db = peak > 1e-5 ? Math.max(-60, Math.min(0, 20 * Math.log10(peak))) : -96;
        setLivePeakDb(Number(db.toFixed(1)));
      }

      if (loopExcerptRef.current && currentActive) {
        const loopStart = currentActive.excerptStartSec;
        const loopEnd = Math.max(loopStart + 2, currentActive.excerptEndSec);
        if (pos >= loopEnd) {
          void startPlaybackAt(loopStart);
          return;
        }
      }

      if (pos >= maxDur) {
        stopAllSources();
        offsetRef.current = 0;
        setCurrentTime(0);
        setLivePeakDb(-96);
        setIsPlaying(false);
        return;
      }

      setCurrentTime(pos);
      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [isPlaying, startPlaybackAt, stopAllSources]);

  const entryIdsSignature = playableEntries.map((e) => e.slotId).join('|');
  useEffect(() => {
    playSeqRef.current += 1;
    stopAllSources();
    offsetRef.current = 0;
    setCurrentTime(0);
    setLivePeakDb(-96);
    setIsPlaying(false);
  }, [entryIdsSignature, stopAllSources]);

  useEffect(() => {
    return () => {
      playSeqRef.current += 1;
      stopAllSources();
      if (audioCtxRef.current) {
        void audioCtxRef.current.close();
        audioCtxRef.current = null;
      }
    };
  }, [stopAllSources]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      ) {
        return;
      }

      if (e.code === 'Space') {
        e.preventDefault();
        if (isPlayingRef.current) pausePlayback();
        else void startPlaybackAt(offsetRef.current);
      } else if (e.key === '0' && referenceTrack) {
        onSelectTrack('ref');
      } else if (/^[1-6]$/.test(e.key)) {
        const idx = Number(e.key) - 1;
        if (tracks[idx]) {
          onSelectTrack(tracks[idx].id);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pausePlayback, startPlaybackAt, tracks, referenceTrack, onSelectTrack]);

  const seekTo = (targetSec: number) => {
    const clamped = Math.max(0, Math.min(maxDuration, targetSec));
    offsetRef.current = clamped;
    setCurrentTime(clamped);
    if (isPlaying) {
      void startPlaybackAt(clamped);
    }
  };

  const handleWaveformClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    seekTo(ratio * maxDuration);
  };

  const handleSliderKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      seekTo(currentTime + 2);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      seekTo(currentTime - 2);
    }
  };

  const lrcLines = useMemo(() => parseLrc(lrcText), [lrcText]);
  const activeLrcIdx = getActiveLrcIndex(lrcLines, currentTime);

  if (!activeEntry) return null;

  const progressPct = Math.min(100, (currentTime / maxDuration) * 100);
  const trackDurationPct = Math.min(100, (activeEntry.metrics.durationSec / maxDuration) * 100);
  const excerptStartPct = (activeEntry.excerptStartSec / maxDuration) * 100;
  const excerptWidthPct =
    ((activeEntry.excerptEndSec - activeEntry.excerptStartSec) / maxDuration) * 100;
  const appliedGainDb = loudnessMatch ? targetLufs - activeEntry.metrics.integratedLufs : 0;
  const meterPct = livePeakDb <= -60 ? 0 : Math.min(100, Math.max(0, ((livePeakDb + 60) / 60) * 100));

  return (
    <section id="odsluch" className="border border-slate-800 bg-[#111622] rounded-lg p-5 space-y-4">
      <input
        ref={lrcFileInputRef}
        type="file"
        accept=".lrc,.txt"
        className="hidden"
        onChange={async (e) => {
          const f = e.target.files?.[0];
          if (f) {
            onChangeLrcText(await f.text());
            setShowLrcEditor(true);
          }
          e.target.value = '';
        }}
      />

      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-slate-100 tracking-tight">
            Zsynchronizowany odsłuch sceniczny A/B i próba LRC
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            {referenceTrack ? 'Klawisz 0 = Oryginał, ' : ''}
            1–{tracks.length} = Wersje, Spacja = Play/Pauza · Kalibracja głośności wg LUFS i realny odsłuch Mono PA.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setLoudnessMatch((v) => !v)}
            className={`flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              loudnessMatch
                ? 'border-cyan-500/50 bg-cyan-500/10 text-cyan-300'
                : 'border-slate-700 bg-[#0D121B] text-slate-400 hover:text-slate-200'
            }`}
          >
            <Volume2 className="w-3.5 h-3.5 shrink-0" />
            <span>Wyrównaj LUFS</span>
          </button>

          <button
            type="button"
            onClick={() => setMonoPreview((v) => !v)}
            className={`flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              monoPreview
                ? 'border-emerald-500/50 bg-emerald-500/10 text-emerald-300'
                : 'border-slate-700 bg-[#0D121B] text-slate-400 hover:text-slate-200'
            }`}
          >
            <Headphones className="w-3.5 h-3.5 shrink-0" />
            <span>Test Mono (PA)</span>
          </button>

          {referenceTrack && (
            <button
              type="button"
              onClick={() => {
                setAlignOffset((v) => !v);
                if (isPlaying) void startPlaybackAt(offsetRef.current);
              }}
              className={`flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                alignOffset
                  ? 'border-cyan-500/40 bg-cyan-500/10 text-cyan-300'
                  : 'border-slate-700 bg-[#0D121B] text-slate-400 hover:text-slate-200'
              }`}
            >
              <Clock className="w-3.5 h-3.5 shrink-0" />
              <span>Sync czasu</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              const next = !loopExcerpt;
              setLoopExcerpt(next);
              if (next && activeEntry) {
                offsetRef.current = activeEntry.excerptStartSec;
                setCurrentTime(activeEntry.excerptStartSec);
                if (isPlaying) void startPlaybackAt(activeEntry.excerptStartSec);
              }
            }}
            className={`flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              loopExcerpt
                ? 'border-amber-500/50 bg-amber-500/10 text-amber-300'
                : 'border-slate-700 bg-[#0D121B] text-slate-400 hover:text-slate-200'
            }`}
          >
            <Repeat className="w-3.5 h-3.5 shrink-0" />
            <span>Pętla refrenu</span>
          </button>

          <button
            type="button"
            onClick={() => setFullscreenLrc(true)}
            className="flex items-center gap-2 px-3 py-1.5 text-xs font-semibold rounded bg-slate-800 hover:bg-slate-700 text-cyan-300 border border-slate-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Maximize2 className="w-3.5 h-3.5 shrink-0" />
            <span>Tryb próby LRC</span>
          </button>
        </div>
      </div>

      {/* Track A/B Selector Strip including 0. Reference Original */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
        {referenceTrack && (
          <button
            type="button"
            onClick={() => onSelectTrack('ref')}
            className={`flex items-center justify-between gap-3 px-3.5 py-2.5 rounded border text-left transition-colors cursor-pointer ${
              activeEntry.slotId === 'ref'
                ? 'border-slate-200 bg-[#1A2232] text-white'
                : 'border-slate-800 bg-[#0D121B] text-slate-300 hover:border-slate-600'
            }`}
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <span className="font-mono text-xs text-slate-400 shrink-0">0.</span>
              <span className="w-2.5 h-2.5 rounded-xs shrink-0 bg-slate-200" />
              <span className="text-xs font-medium truncate">Oryginał: {referenceTrack.name}</span>
            </div>
            <span className="font-mono tabular-nums text-xs text-slate-400 shrink-0">
              {referenceTrack.metrics.integratedLufs.toFixed(1)} LUFS
            </span>
          </button>
        )}

        {tracks.map((track, idx) => {
          const isSelected = track.id === activeEntry.slotId;
          return (
            <button
              key={track.id}
              type="button"
              onClick={() => onSelectTrack(track.id)}
              className={`flex items-center justify-between gap-3 px-3.5 py-2.5 rounded border text-left transition-colors cursor-pointer ${
                isSelected
                  ? 'border-cyan-500/60 bg-[#0D1624] text-slate-100'
                  : 'border-slate-800 bg-[#0D121B] text-slate-400 hover:border-slate-700 hover:text-slate-200'
              }`}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="font-mono text-xs text-slate-500 shrink-0">{idx + 1}.</span>
                <span
                  className="w-2.5 h-2.5 rounded-xs shrink-0"
                  style={{ backgroundColor: track.color }}
                />
                <span className="text-xs font-medium truncate">{track.name}</span>
              </div>
              <span className="font-mono tabular-nums text-xs text-slate-400 shrink-0">
                {track.metrics.technicalScore}/100
              </span>
            </button>
          );
        })}
      </div>

      {/* Transport, Waveform & Real-Time Output Meter */}
      <div className="border border-slate-800 bg-[#0D121B] rounded p-3.5 flex flex-col sm:flex-row items-stretch sm:items-center gap-4">
        <button
          type="button"
          onClick={() => (isPlaying ? pausePlayback() : void startPlaybackAt(offsetRef.current))}
          aria-label={isPlaying ? 'Pauza' : 'Odtwórz'}
          className="w-11 h-11 rounded bg-cyan-500 hover:bg-cyan-400 text-slate-950 flex items-center justify-center shrink-0 transition-colors cursor-pointer"
        >
          {isPlaying ? <Pause className="w-5 h-5" /> : <Play className="w-5 h-5 ml-0.5" />}
        </button>

        <div className="flex-1 min-w-0">
          <div
            onClick={handleWaveformClick}
            onKeyDown={handleSliderKeyDown}
            role="slider"
            aria-label="Pozycja odtwarzania"
            aria-valuemin={0}
            aria-valuemax={Math.round(maxDuration)}
            aria-valuenow={Math.round(currentTime)}
            tabIndex={0}
            className="relative h-14 flex items-center cursor-pointer select-none overflow-hidden rounded focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-cyan-400"
          >
            <div
              className="absolute top-0 bottom-0 bg-amber-500/10 border-x border-amber-500/30 pointer-events-none"
              style={{ left: `${excerptStartPct}%`, width: `${excerptWidthPct}%` }}
            />

            <div
              className="h-full flex items-center gap-[2px]"
              style={{ width: `${trackDurationPct}%` }}
            >
              {activeEntry.metrics.waveformPeaks.map((peak, i) => {
                const barTime =
                  (i / activeEntry.metrics.waveformPeaks.length) * activeEntry.metrics.durationSec;
                const isPlayed = barTime <= currentTime;
                const heightPct = Math.max(8, Math.round(peak * 100));
                return (
                  <div
                    key={i}
                    className="flex-1 rounded-xs transition-colors"
                    style={{
                      height: `${heightPct}%`,
                      backgroundColor: isPlayed ? activeEntry.color : '#263248',
                    }}
                  />
                );
              })}
            </div>

            <div
              className="absolute top-0 bottom-0 w-0.5 bg-white pointer-events-none"
              style={{ left: `${progressPct}%` }}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono tabular-nums text-slate-400 mt-1.5">
            <span>
              {formatTime(currentTime)} / {formatTime(activeEntry.metrics.durationSec)} ·{' '}
              {activeEntry.metrics.bpm} BPM · {activeEntry.metrics.musicalKey}
            </span>
            <div className="flex items-center gap-3">
              <span>
                {monoPreview ? 'Mono PA' : 'Stereo'} · Wyrównanie:{' '}
                {appliedGainDb === 0 ? '0.0 dB' : `${appliedGainDb.toFixed(1)} dB`}
              </span>
              <span className="flex items-center gap-1.5">
                <span className="w-16 h-1.5 bg-slate-800 rounded-xs overflow-hidden inline-block">
                  <span
                    className="block h-full transition-all duration-75"
                    style={{
                      width: `${meterPct}%`,
                      backgroundColor:
                        livePeakDb > -1 ? '#F43F5E' : livePeakDb > -6 ? '#F59E0B' : '#06B6D4',
                    }}
                  />
                </span>
                <span className="w-14 text-right">
                  {livePeakDb <= -60 ? '— dB' : `${livePeakDb.toFixed(1)}`}
                </span>
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Compact LRC Karaoke Preview & Controls */}
      <div className="border border-slate-800 bg-[#0D121B] rounded p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="text-xs min-w-0">
            <span className="font-medium text-slate-200">Tekst próby karaoke (LRC): </span>
            <span className="text-slate-400 truncate">
              {activeLrcIdx >= 0 && lrcLines[activeLrcIdx]
                ? lrcLines[activeLrcIdx].text
                : lrcLines.length > 0
                  ? lrcLines[0].text
                  : 'Brak załadowanego tekstu LRC'}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => lrcFileInputRef.current?.click()}
              className="flex items-center gap-1.5 px-2.5 py-1 text-xs rounded border border-slate-700 text-slate-300 hover:text-slate-100 transition-colors cursor-pointer"
            >
              <Upload className="w-3 h-3" />
              <span>Wgraj .lrc</span>
            </button>
            <button
              type="button"
              onClick={() => {
                onChangeLrcText(DEMO_LRC_TEXT);
                setShowLrcEditor(true);
              }}
              className="px-2.5 py-1 text-xs rounded border border-slate-700 text-slate-300 hover:text-slate-100 transition-colors cursor-pointer"
            >
              Przykładowy LRC
            </button>
            <button
              type="button"
              onClick={() => setShowLrcEditor((v) => !v)}
              className="px-2.5 py-1 text-xs rounded border border-slate-700 text-slate-300 hover:text-slate-100 transition-colors cursor-pointer"
            >
              {showLrcEditor ? 'Ukryj edytor LRC' : 'Edytuj tekst LRC'}
            </button>
          </div>
        </div>

        {showLrcEditor && (
          <textarea
            value={lrcText}
            onChange={(e) => onChangeLrcText(e.target.value)}
            rows={4}
            placeholder="[00:12.40] Wklej tutaj wersy ze znacznikami czasu LRC..."
            className="w-full rounded border border-slate-700 bg-[#0B0E14] px-3 py-2 text-xs font-mono text-slate-200 placeholder:text-slate-600 focus:outline-none focus:border-cyan-500"
          />
        )}
      </div>

      <LrcRehearsalOverlay
        isOpen={fullscreenLrc}
        onClose={() => setFullscreenLrc(false)}
        lrcLines={lrcLines}
        currentTime={currentTime}
        durationSec={activeEntry.metrics.durationSec}
        isPlaying={isPlaying}
        onTogglePlay={() => (isPlaying ? pausePlayback() : void startPlaybackAt(offsetRef.current))}
        onSeek={seekTo}
        tracks={tracks}
        referenceTrack={referenceTrack}
        activeSlotId={activeEntry.slotId}
        onSelectSlot={onSelectTrack}
        monoPreview={monoPreview}
        onToggleMono={() => setMonoPreview((v) => !v)}
      />
    </section>
  );
};
