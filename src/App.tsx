import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AudioLines, Disc3, Loader2, Trash2, Upload } from 'lucide-react';
import { AbPlayerDeck } from './components/AbPlayerDeck';
import { AcousticRadar } from './components/AcousticRadar';
import { ComparisonMatrix } from './components/ComparisonMatrix';
import { SeparatorPanel } from './components/SeparatorPanel';
import { SpectrumVisualizer } from './components/SpectrumVisualizer';
import { VerdictPanel } from './components/VerdictPanel';
import {
  analyzeAudioBuffer,
  computeReferenceComparison,
  extractExcerptWavBase64,
} from './lib/audioAnalyzer';
import { generateSyntheticInstrumentalDemos } from './lib/demoSynthesizer';
import { DEMO_LRC_TEXT } from './lib/lrcParser';
import type { AiComparisonReport, AnalyzedTrack, ReferenceTrack } from './types/audio';

const TRACK_COLORS = ['#06B6D4', '#F59E0B', '#10B981', '#EC4899', '#8B5CF6', '#38BDF8'];
const MAX_TRACKS = 6;
const REFERENCE_SLOT_ID = 'ref';

function getFormatLabel(fileName: string): string {
  const ext = fileName.split('.').pop()?.toUpperCase();
  if (!ext || ext.length > 5) return 'AUDIO';
  return ext;
}

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function pickNextColor(usedColors: Set<string>, fallbackIndex: number): string {
  for (const c of TRACK_COLORS) {
    if (!usedColors.has(c)) return c;
  }
  return TRACK_COLORS[fallbackIndex % TRACK_COLORS.length];
}

export default function App() {
  const [tracks, setTracks] = useState<AnalyzedTrack[]>([]);
  const [referenceTrack, setReferenceTrack] = useState<ReferenceTrack | null>(null);
  const [activeTrackId, setActiveTrackId] = useState<string>('');
  const [hiddenTrackIds, setHiddenTrackIds] = useState<Set<string>>(new Set());
  const [lrcText, setLrcText] = useState<string>('');

  const [isDecoding, setIsDecoding] = useState(false);
  const [decodeError, setDecodeError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const [aiReport, setAiReport] = useState<AiComparisonReport | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const refFileInputRef = useRef<HTMLInputElement | null>(null);
  const dragCounterRef = useRef(0);
  const tracksRef = useRef<AnalyzedTrack[]>([]);
  const referenceTrackRef = useRef<ReferenceTrack | null>(null);
  const baseVocalPocketMapRef = useRef<Map<string, number>>(new Map());
  const decodeSeqRef = useRef<number>(0);

  tracksRef.current = tracks;
  referenceTrackRef.current = referenceTrack;

  const applyReferenceToTrackList = useCallback(
    (list: AnalyzedTrack[], refTrack: ReferenceTrack | null): AnalyzedTrack[] => {
      return list.map((track) => {
        const originalPocket =
          baseVocalPocketMapRef.current.get(track.id) ?? track.metrics.radar.vocalPocket;

        if (!refTrack) {
          return {
            ...track,
            referenceComparison: undefined,
            metrics: {
              ...track.metrics,
              technicalScore: track.metrics.baseTechnicalScore,
              radar: {
                ...track.metrics.radar,
                vocalPocket: originalPocket,
              },
            },
          };
        }

        const { comparison, updatedScore, updatedVocalPocket } = computeReferenceComparison(
          track.buffer,
          track.metrics,
          refTrack.buffer,
          refTrack.metrics
        );

        return {
          ...track,
          referenceComparison: comparison,
          metrics: {
            ...track.metrics,
            technicalScore: updatedScore,
            radar: {
              ...track.metrics.radar,
              vocalPocket: updatedVocalPocket,
            },
          },
        };
      });
    },
    []
  );

  // Keep activeTrackId valid (supports 'ref' when referenceTrack is loaded!)
  useEffect(() => {
    if (tracks.length === 0) {
      if (activeTrackId !== '') setActiveTrackId('');
    } else if (
      !(activeTrackId === REFERENCE_SLOT_ID && referenceTrack) &&
      !tracks.some((t) => t.id === activeTrackId)
    ) {
      setActiveTrackId(tracks[0].id);
    }
  }, [tracks, referenceTrack, activeTrackId]);

  useEffect(() => {
    return () => {
      for (const t of tracksRef.current) {
        URL.revokeObjectURL(t.objectUrl);
      }
      if (referenceTrackRef.current) {
        URL.revokeObjectURL(referenceTrackRef.current.objectUrl);
      }
    };
  }, []);

  const processFiles = useCallback(
    async (fileList: FileList | File[]) => {
      const files = Array.from(fileList);
      if (files.length === 0) return;

      const remainingSlots = MAX_TRACKS - tracksRef.current.length;
      if (remainingSlots <= 0) {
        setDecodeError(`Osiągnięto limit ${MAX_TRACKS} wersji instrumentalnych w jednej sesji.`);
        return;
      }

      const seq = ++decodeSeqRef.current;
      const accepted = files.slice(0, remainingSlots);
      setIsDecoding(true);
      setDecodeError(null);
      setAiReport(null);
      setAiError(null);

      const decodeCtx = new AudioContext();
      const newlyAnalyzed: AnalyzedTrack[] = [];
      const usedColors = new Set(tracksRef.current.map((t) => t.color));

      try {
        for (let i = 0; i < accepted.length; i++) {
          const file = accepted[i];
          const arrayBuf = await file.arrayBuffer();
          const audioBuffer = await decodeCtx.decodeAudioData(arrayBuf.slice(0));
          if (seq !== decodeSeqRef.current) {
            for (const t of newlyAnalyzed) URL.revokeObjectURL(t.objectUrl);
            return;
          }
          const { metrics, excerptStartSec, excerptEndSec } = analyzeAudioBuffer(audioBuffer);
          const color = pickNextColor(usedColors, tracksRef.current.length + newlyAnalyzed.length);
          usedColors.add(color);
          const id = `track-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

          baseVocalPocketMapRef.current.set(id, metrics.radar.vocalPocket);

          newlyAnalyzed.push({
            id,
            name: file.name.replace(/\.[^/.]+$/, ''),
            fileSizeBytes: file.size,
            formatLabel: getFormatLabel(file.name),
            isDemo: false,
            color,
            buffer: audioBuffer,
            objectUrl: URL.createObjectURL(file),
            metrics,
            excerptStartSec,
            excerptEndSec,
          });
        }

        const currentRef = referenceTrackRef.current;
        const withRef = applyReferenceToTrackList(newlyAnalyzed, currentRef);
        setTracks((prev) => [...prev, ...withRef]);
      } catch (err: unknown) {
        for (const t of newlyAnalyzed) {
          URL.revokeObjectURL(t.objectUrl);
        }
        if (seq !== decodeSeqRef.current) return;
        const msg =
          err instanceof Error
            ? err.message
            : 'Nie udało się zdekodować jednego z plików audio.';
        setDecodeError(
          `Błąd dekodowania pliku audio (${msg}). Upewnij się, że plik jest w formacie WAV, FLAC, MP3, OGG lub M4A.`
        );
      } finally {
        await decodeCtx.close();
        if (seq === decodeSeqRef.current) setIsDecoding(false);
      }
    },
    [applyReferenceToTrackList]
  );

  const handleUploadReferenceFile = useCallback(
    async (file: File) => {
      const seq = ++decodeSeqRef.current;
      setIsDecoding(true);
      setDecodeError(null);
      setAiReport(null);
      setAiError(null);

      const decodeCtx = new AudioContext();
      try {
        const audioBuffer = await decodeCtx.decodeAudioData((await file.arrayBuffer()).slice(0));
        if (seq !== decodeSeqRef.current) return;
        const { metrics, excerptStartSec, excerptEndSec } = analyzeAudioBuffer(audioBuffer);

        if (referenceTrackRef.current) {
          URL.revokeObjectURL(referenceTrackRef.current.objectUrl);
        }

        const nextRef: ReferenceTrack = {
          id: `ref-${Date.now()}`,
          name: file.name.replace(/\.[^/.]+$/, ''),
          fileSizeBytes: file.size,
          formatLabel: getFormatLabel(file.name),
          isDemo: false,
          buffer: audioBuffer,
          objectUrl: URL.createObjectURL(file),
          metrics,
          excerptStartSec,
          excerptEndSec,
        };

        setReferenceTrack(nextRef);
        setTracks((prev) => applyReferenceToTrackList(prev, nextRef));
      } catch (err: unknown) {
        if (seq !== decodeSeqRef.current) return;
        const msg = err instanceof Error ? err.message : 'Błąd dekodowania pliku referencyjnego.';
        setDecodeError(`Nie udało się wczytać oryginału referencyjnego (${msg}).`);
      } finally {
        await decodeCtx.close();
        if (seq === decodeSeqRef.current) setIsDecoding(false);
      }
    },
    [applyReferenceToTrackList]
  );

  const handleClearReference = () => {
    if (referenceTrack) {
      URL.revokeObjectURL(referenceTrack.objectUrl);
    }
    setReferenceTrack(null);
    setTracks((prev) => applyReferenceToTrackList(prev, null));
    if (activeTrackId === REFERENCE_SLOT_ID && tracks[0]) {
      setActiveTrackId(tracks[0].id);
    }
    setAiReport(null);
  };

  const handleSeparationComplete = useCallback(
    ({
      originalFile,
      originalBuffer,
      instrumentalFile,
      instrumentalBuffer,
    }: {
      originalFile: File;
      originalBuffer: AudioBuffer;
      instrumentalFile: File;
      instrumentalBuffer: AudioBuffer;
      sourceLabel: string;
    }) => {
      setDecodeError(null);
      setAiReport(null);
      setAiError(null);

      const origAnalyzed = analyzeAudioBuffer(originalBuffer);
      if (referenceTrackRef.current) {
        URL.revokeObjectURL(referenceTrackRef.current.objectUrl);
      }
      const nextRef: ReferenceTrack = {
        id: `ref-${Date.now()}`,
        name: originalFile.name.replace(/\.[^/.]+$/, ''),
        fileSizeBytes: originalFile.size,
        formatLabel: getFormatLabel(originalFile.name),
        isDemo: false,
        buffer: originalBuffer,
        objectUrl: URL.createObjectURL(originalFile),
        metrics: origAnalyzed.metrics,
        excerptStartSec: origAnalyzed.excerptStartSec,
        excerptEndSec: origAnalyzed.excerptEndSec,
      };
      setReferenceTrack(nextRef);

      const existingTracks = tracksRef.current;
      let targetTracks = existingTracks;
      if (existingTracks.length >= MAX_TRACKS) {
        const demoTrack = existingTracks.find((t) => t.isDemo);
        if (demoTrack) {
          URL.revokeObjectURL(demoTrack.objectUrl);
          baseVocalPocketMapRef.current.delete(demoTrack.id);
          targetTracks = existingTracks.filter((t) => t.id !== demoTrack.id);
        } else {
          setDecodeError(
            `Osiągnięto limit ${MAX_TRACKS} ścieżek w tabeli porównawczej. Plik jest gotowy do pobrania w panelu separatora; usuń jedną wersję, aby dodać nową do sesji.`
          );
          setTracks((prev) => applyReferenceToTrackList(prev, nextRef));
          return;
        }
      }

      const instAnalyzed = analyzeAudioBuffer(instrumentalBuffer);
      const usedColors = new Set(targetTracks.map((t) => t.color));
      const color = pickNextColor(usedColors, targetTracks.length);
      const id = `sep-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      baseVocalPocketMapRef.current.set(id, instAnalyzed.metrics.radar.vocalPocket);

      const newTrack: AnalyzedTrack = {
        id,
        name: instrumentalFile.name.replace(/\.[^/.]+$/, ''),
        fileSizeBytes: instrumentalFile.size,
        formatLabel: getFormatLabel(instrumentalFile.name),
        isDemo: false,
        color,
        buffer: instrumentalBuffer,
        objectUrl: URL.createObjectURL(instrumentalFile),
        metrics: instAnalyzed.metrics,
        excerptStartSec: instAnalyzed.excerptStartSec,
        excerptEndSec: instAnalyzed.excerptEndSec,
      };

      const combined = applyReferenceToTrackList([...targetTracks, newTrack], nextRef);
      setTracks(combined);
      setActiveTrackId(newTrack.id);
    },
    [applyReferenceToTrackList]
  );

  const handleLoadDemoTracks = async () => {
    const seq = ++decodeSeqRef.current;
    setIsDecoding(true);
    setDecodeError(null);
    setAiReport(null);
    setAiError(null);

    try {
      const presets = await generateSyntheticInstrumentalDemos();
      if (seq !== decodeSeqRef.current) return;

      for (const t of tracksRef.current) {
        URL.revokeObjectURL(t.objectUrl);
      }
      if (referenceTrackRef.current) {
        URL.revokeObjectURL(referenceTrackRef.current.objectUrl);
      }
      baseVocalPocketMapRef.current.clear();

      const refPreset = presets.find((p) => p.isReference) ?? null;
      const instPresets = presets.filter((p) => !p.isReference);

      let nextRef: ReferenceTrack | null = null;
      if (refPreset) {
        const { metrics, excerptStartSec, excerptEndSec } = analyzeAudioBuffer(refPreset.buffer);
        nextRef = {
          id: `demo-ref-${Date.now()}`,
          name: refPreset.name,
          fileSizeBytes: refPreset.blob.size,
          formatLabel: refPreset.formatLabel,
          isDemo: true,
          buffer: refPreset.buffer,
          objectUrl: URL.createObjectURL(refPreset.blob),
          metrics,
          excerptStartSec,
          excerptEndSec,
        };
      }

      const rawAnalyzed: AnalyzedTrack[] = instPresets.map((preset, idx) => {
        const { metrics, excerptStartSec, excerptEndSec } = analyzeAudioBuffer(preset.buffer);
        const id = `demo-${idx + 1}-${Date.now()}`;
        baseVocalPocketMapRef.current.set(id, metrics.radar.vocalPocket);
        return {
          id,
          name: preset.name,
          fileSizeBytes: preset.blob.size,
          formatLabel: preset.formatLabel,
          isDemo: true,
          color: TRACK_COLORS[idx % TRACK_COLORS.length],
          buffer: preset.buffer,
          objectUrl: URL.createObjectURL(preset.blob),
          metrics,
          excerptStartSec,
          excerptEndSec,
        };
      });

      const compared = applyReferenceToTrackList(rawAnalyzed, nextRef);
      setReferenceTrack(nextRef);
      setTracks(compared);
      setHiddenTrackIds(new Set());
      setLrcText(DEMO_LRC_TEXT);
      if (compared[0]) setActiveTrackId(compared[0].id);
    } catch (err: unknown) {
      if (seq !== decodeSeqRef.current) return;
      setDecodeError(
        err instanceof Error ? err.message : 'Nie udało się wygenerować próbek testowych.'
      );
    } finally {
      if (seq === decodeSeqRef.current) setIsDecoding(false);
    }
  };

  const handleRemoveTrack = (id: string) => {
    baseVocalPocketMapRef.current.delete(id);
    setTracks((prev) => {
      const target = prev.find((t) => t.id === id);
      if (target) URL.revokeObjectURL(target.objectUrl);
      return prev.filter((t) => t.id !== id);
    });
    setHiddenTrackIds((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    setAiReport(null);
  };

  const handleClearAll = () => {
    decodeSeqRef.current += 1;
    for (const t of tracks) {
      URL.revokeObjectURL(t.objectUrl);
    }
    if (referenceTrack) {
      URL.revokeObjectURL(referenceTrack.objectUrl);
    }
    baseVocalPocketMapRef.current.clear();
    setTracks([]);
    setReferenceTrack(null);
    setActiveTrackId('');
    setHiddenTrackIds(new Set());
    setLrcText('');
    setDecodeError(null);
    setAiReport(null);
    setAiError(null);
  };

  const handleToggleVisibility = (id: string) => {
    setHiddenTrackIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleRunAiAnalysis = async () => {
    if (tracks.length === 0) return;
    setAiLoading(true);
    setAiError(null);

    try {
      const payloadTracks = await Promise.all(
        tracks.map(async (track) => {
          const wavBase64 = await extractExcerptWavBase64(
            track.buffer,
            track.excerptStartSec,
            track.excerptEndSec
          );
          return {
            id: track.id,
            name: track.name,
            wavBase64,
            excerptStartSec: track.excerptStartSec,
            excerptEndSec: track.excerptEndSec,
            dspSummary: {
              sampleRate: track.metrics.sampleRate,
              channels: track.metrics.channels,
              bpm: track.metrics.bpm,
              musicalKey: track.metrics.musicalKey,
              camelotKey: track.metrics.camelotKey,
              integratedLufs: track.metrics.integratedLufs,
              truePeakDb: track.metrics.truePeakDb,
              truePeakOvers: track.metrics.truePeakOvers,
              vocalReverbTailIndex: track.metrics.vocalReverbTailIndex,
              integratedRmsDb: track.metrics.integratedRmsDb,
              samplePeakDb: track.metrics.samplePeakDb,
              crestFactorDb: track.metrics.crestFactorDb,
              effectiveBandwidthHz: track.metrics.effectiveBandwidthHz,
              hfArtifactIndex: track.metrics.hfArtifactIndex,
              stereoCorrelation: track.metrics.stereoCorrelation,
              lowEndMonoCorrelation: track.metrics.lowEndMonoCorrelation,
              monoLossDb: track.metrics.monoLossDb,
              centerVocalBandPct: track.metrics.centerVocalBandPct,
              transientPunchDb: track.metrics.transientPunchDb,
              clippedSamples: track.metrics.clippedSamples,
              technicalScore: track.metrics.technicalScore,
              referenceComparison: track.referenceComparison
                ? {
                    offsetMs: track.referenceComparison.offsetMs,
                    vocalAttenuationDb: track.referenceComparison.vocalAttenuationDb,
                    vocalBleedIndex: track.referenceComparison.vocalBleedIndex,
                    instrumentalRetentionPct:
                      track.referenceComparison.instrumentalRetentionPct,
                  }
                : undefined,
            },
          };
        })
      );

      let referencePayload = null;
      if (referenceTrack) {
        const refBase64 = await extractExcerptWavBase64(
          referenceTrack.buffer,
          referenceTrack.excerptStartSec,
          referenceTrack.excerptEndSec
        );
        referencePayload = {
          name: referenceTrack.name,
          wavBase64: refBase64,
          bpm: referenceTrack.metrics.bpm,
          musicalKey: referenceTrack.metrics.musicalKey,
          camelotKey: referenceTrack.metrics.camelotKey,
          excerptStartSec: referenceTrack.excerptStartSec,
          excerptEndSec: referenceTrack.excerptEndSec,
        };
      }

      const response = await fetch('/api/analyze-instrumentals', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tracks: payloadTracks,
          referenceTrack: referencePayload,
        }),
      });

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data?.error || `Błąd serwera (${response.status})`);
      }

      setAiReport(data as AiComparisonReport);
    } catch (err: unknown) {
      setAiError(err instanceof Error ? err.message : 'Nieznany błąd podczas komunikacji z AI.');
    } finally {
      setAiLoading(false);
    }
  };

  const handleDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragCounterRef.current += 1;
    setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
    if (dragCounterRef.current === 0) {
      setIsDragging(false);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragCounterRef.current = 0;
    setIsDragging(false);
    if (e.dataTransfer.files?.length) {
      void processFiles(e.dataTransfer.files);
    }
  };

  const bestDspTrack =
    tracks.length > 0
      ? [...tracks].sort((a, b) => b.metrics.technicalScore - a.metrics.technicalScore)[0]
      : null;

  const bestAttenuationTrack =
    referenceTrack && tracks.length > 0
      ? [...tracks].sort(
          (a, b) =>
            (b.referenceComparison?.vocalAttenuationDb ?? -99) -
            (a.referenceComparison?.vocalAttenuationDb ?? -99)
        )[0]
      : null;

  const lowestVocalCenter =
    tracks.length > 0
      ? Math.min(...tracks.map((t) => t.metrics.centerVocalBandPct))
      : 0;
  const bestLowEndMono =
    tracks.length > 0
      ? Math.max(...tracks.map((t) => t.metrics.lowEndMonoCorrelation))
      : 0;
  const totalClipped = tracks.reduce(
    (acc, t) => acc + t.metrics.clippedSamples + t.metrics.truePeakOvers,
    0
  );

  return (
    <div
      className="min-h-screen bg-[#0B0E14] text-slate-100 flex flex-col"
      onDragEnter={handleDragEnter}
      onDragOver={(e) => e.preventDefault()}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="audio/*,.wav,.flac,.mp3,.ogg,.m4a,.aac"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files) {
            void processFiles(e.target.files);
            e.target.value = '';
          }
        }}
      />

      <input
        ref={refFileInputRef}
        type="file"
        accept="audio/*,.wav,.flac,.mp3,.ogg,.m4a,.aac"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void handleUploadReferenceFile(f);
          e.target.value = '';
        }}
      />

      {/* Top Bar Contract: 3 zones separated by gap-8 */}
      <header className="border-b border-slate-800/90 bg-[#0B0E14]/95 sticky top-0 z-30 backdrop-blur-sm">
        <div className="max-w-[1360px] mx-auto px-6 py-3.5 flex items-center justify-between gap-8">
          <a
            href="#analiza"
            className="text-lg font-semibold tracking-tight text-slate-100 whitespace-nowrap shrink-0"
          >
            StemLab
          </a>

          <nav className="hidden md:flex items-center gap-7 text-sm font-medium text-slate-400">
            <a
              href="#separator"
              className="hover:text-slate-100 transition-colors whitespace-nowrap shrink-0"
            >
              Separator
            </a>
            <a
              href="#widmo"
              className="hover:text-slate-100 transition-colors whitespace-nowrap shrink-0"
            >
              Widmo
            </a>
            <a
              href="#odsluch"
              className="hover:text-slate-100 transition-colors whitespace-nowrap shrink-0"
            >
              Odsłuch A/B
            </a>
            <a
              href="#werdykt"
              className="hover:text-slate-100 transition-colors whitespace-nowrap shrink-0"
            >
              Werdykt
            </a>
          </nav>

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="px-4 py-2 text-xs font-semibold rounded bg-cyan-500 hover:bg-cyan-400 text-slate-950 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            Dodaj pliki
          </button>
        </div>
      </header>

      <main id="analiza" className="flex-1 max-w-[1360px] w-full mx-auto px-6 py-8 space-y-8">
        {/* ZONE 1: Studio Intake + MVSEP Separator */}
        <section className="space-y-5">
          <div className="flex flex-wrap items-end justify-between gap-6">
            <div className="space-y-2 max-w-3xl">
              <h1
                className="text-2xl sm:text-3xl font-semibold text-slate-100 tracking-tight"
                style={{ textWrap: 'balance' }}
              >
                Analiza i separacja instrumentali pod scenę oraz karaoke
              </h1>
              <p className="text-sm text-slate-400 leading-relaxed">
                Odseparuj wokal z utworu przez MVSEP.com albo wgraj gotowe instrumentale z oryginałem
                referencyjnym. Sprawdź LUFS, True Peak, fazę basu PA, spektrogram, przećwicz tekst LRC
                i wyeksportuj gotowy podkład WAV.
              </p>
            </div>

            {(tracks.length > 0 || referenceTrack) && (
              <div className="flex items-center gap-3 shrink-0">
                <button
                  type="button"
                  onClick={handleLoadDemoTracks}
                  disabled={isDecoding}
                  className="px-3.5 py-2 text-xs font-medium rounded border border-slate-700 text-slate-300 hover:text-slate-100 hover:border-slate-600 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Próbki testowe
                </button>
                <button
                  type="button"
                  onClick={handleClearAll}
                  className="px-3.5 py-2 text-xs font-medium rounded border border-slate-800 text-slate-400 hover:text-rose-300 hover:border-rose-500/40 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Wyczyść sesję
                </button>
              </div>
            )}
          </div>

          {decodeError && (
            <div className="border border-rose-500/40 bg-rose-500/10 rounded-lg p-4 text-xs text-rose-200">
              {decodeError}
            </div>
          )}

          {/* Balanced 12-col Studio Split: 7 cols Tracks & Reference / 5 cols MVSEP Separator */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
            <div className="lg:col-span-7 flex flex-col gap-4">
              {/* Reference Original Slot */}
              <div className="border border-slate-800 bg-[#111622] rounded-lg p-4 flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-9 h-9 rounded bg-[#0D121B] border border-slate-800 flex items-center justify-center text-slate-300 shrink-0">
                    <Disc3 className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-slate-300">
                      Oryginał referencyjny z wokalem (opcjonalnie)
                    </div>
                    {referenceTrack ? (
                      <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-400 font-mono tabular-nums mt-0.5">
                        <span className="text-slate-100 font-sans font-medium truncate max-w-[210px]">
                          {referenceTrack.name}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{formatDuration(referenceTrack.metrics.durationSec)}</span>
                        <span aria-hidden="true">·</span>
                        <span>{referenceTrack.metrics.integratedLufs.toFixed(1)} LUFS</span>
                        <span aria-hidden="true">·</span>
                        <span>{referenceTrack.metrics.bpm} BPM</span>
                        <span aria-hidden="true">·</span>
                        <span>{referenceTrack.metrics.camelotKey}</span>
                      </div>
                    ) : (
                      <div className="text-xs text-slate-500 mt-0.5">
                        Wgraj pełny utwór, aby zmierzyć tłumienie głosu (dB), indeks wycieku i widmo Δ dB.
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={isDecoding}
                    onClick={() => refFileInputRef.current?.click()}
                    className="px-3 py-1.5 text-xs font-medium rounded border border-slate-700 bg-[#0D121B] hover:border-slate-500 text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {referenceTrack ? 'Zmień oryginał' : 'Wgraj oryginał'}
                  </button>
                  {referenceTrack && (
                    <button
                      type="button"
                      onClick={handleClearReference}
                      aria-label="Usuń oryginał referencyjny"
                      className="p-1.5 text-slate-400 hover:text-rose-400 transition-colors cursor-pointer"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  )}
                </div>
              </div>

              {/* Instrumental Tracks Intake or Grid */}
              {tracks.length === 0 ? (
                <div
                  onClick={() => fileInputRef.current?.click()}
                  className={`flex-1 border border-dashed rounded-lg p-8 flex flex-col items-center justify-center text-center transition-colors cursor-pointer ${
                    isDragging
                      ? 'border-cyan-400 bg-cyan-500/5'
                      : 'border-slate-700 bg-[#111622] hover:border-slate-600'
                  }`}
                >
                  <div className="max-w-md space-y-4">
                    <div className="w-11 h-11 rounded-lg bg-[#0D121B] border border-slate-800 flex items-center justify-center mx-auto text-cyan-400">
                      {isDecoding ? (
                        <Loader2 className="w-5 h-5 animate-spin" />
                      ) : (
                        <Upload className="w-5 h-5" />
                      )}
                    </div>

                    <div className="space-y-1">
                      <div className="text-sm font-medium text-slate-100">
                        {isDecoding
                          ? 'Dekodowanie i analiza sceniczna audio...'
                          : 'Upuść gotowe wersje instrumentalne tutaj lub kliknij'}
                      </div>
                      <p className="text-xs text-slate-400">
                        WAV, FLAC, MP3, OGG, M4A · Maksymalnie {MAX_TRACKS} wersji w sesji porównawczej
                      </p>
                    </div>

                    <div
                      className="pt-1 flex flex-wrap items-center justify-center gap-2.5"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        disabled={isDecoding}
                        className="px-4 py-2 text-xs font-semibold rounded bg-cyan-500 hover:bg-cyan-400 text-slate-950 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        Wybierz instrumentale
                      </button>
                      <button
                        type="button"
                        onClick={handleLoadDemoTracks}
                        disabled={isDecoding}
                        className="px-3.5 py-2 text-xs font-medium rounded border border-slate-700 bg-[#0D121B] hover:border-slate-500 text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        Zestaw demo (Oryginał + 3 + LRC)
                      </button>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 flex-1 content-start">
                  {tracks.map((track) => (
                    <div
                      key={track.id}
                      className="border border-slate-800 bg-[#111622] rounded-lg px-4 py-3 flex items-center justify-between gap-3"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-2">
                          <span
                            className="w-2.5 h-2.5 rounded-xs shrink-0"
                            style={{ backgroundColor: track.color }}
                          />
                          <span className="text-sm font-medium text-slate-100 truncate">
                            {track.name}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-400 font-mono tabular-nums">
                          <span>{track.metrics.integratedLufs.toFixed(1)} LUFS</span>
                          <span aria-hidden="true">·</span>
                          <span>{track.metrics.truePeakDb.toFixed(1)} dBTP</span>
                          <span aria-hidden="true">·</span>
                          <span>{track.metrics.bpm} BPM</span>
                          <span aria-hidden="true">·</span>
                          <span className="text-cyan-300">{track.metrics.technicalScore}/100</span>
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => handleRemoveTrack(track.id)}
                        aria-label={`Usuń ${track.name}`}
                        className="p-2 text-slate-500 hover:text-rose-400 transition-colors shrink-0 cursor-pointer"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  ))}

                  {tracks.length < MAX_TRACKS && (
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      disabled={isDecoding}
                      className="border border-dashed border-slate-700 hover:border-cyan-500/60 bg-[#0D121B] rounded-lg px-4 py-3 flex items-center justify-center gap-2 text-xs font-medium text-slate-400 hover:text-cyan-300 transition-colors cursor-pointer min-h-[64px]"
                    >
                      {isDecoding ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          <span>Przetwarzanie...</span>
                        </>
                      ) : (
                        <>
                          <AudioLines className="w-4 h-4" />
                          <span>Dodaj wersję ({tracks.length}/{MAX_TRACKS})</span>
                        </>
                      )}
                    </button>
                  )}
                </div>
              )}
            </div>

            <div className="lg:col-span-5">
              <SeparatorPanel onSeparationComplete={handleSeparationComplete} />
            </div>
          </div>
        </section>

        {tracks.length > 0 && (
          <>
            {/* ZONE 2: Precision Telemetry KPIs + Spectrum/Spectrogram & Radar */}
            <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="border border-slate-800 bg-[#111622] rounded-lg p-4">
                <div className="text-xs text-slate-400">Lider na scenę / karaoke</div>
                <div className="text-2xl font-mono tabular-nums font-semibold text-cyan-300 mt-1">
                  {bestDspTrack?.metrics.technicalScore ?? 0}
                  <span className="text-xs text-slate-500 ml-1.5">/ 100 pkt</span>
                </div>
                <div className="text-xs text-slate-400 truncate mt-1">
                  {bestDspTrack?.name}
                </div>
              </div>

              <div className="border border-slate-800 bg-[#111622] rounded-lg p-4">
                <div className="text-xs text-slate-400">Głośność i szczyt lidera</div>
                <div className="text-2xl font-mono tabular-nums font-semibold text-slate-100 mt-1">
                  {bestDspTrack?.metrics.integratedLufs.toFixed(1) ?? '-14.0'}
                  <span className="text-xs text-slate-500 ml-1.5">LUFS</span>
                </div>
                <div className="text-xs text-slate-400 font-mono mt-1">
                  True Peak: {bestDspTrack?.metrics.truePeakDb.toFixed(1) ?? '-1.0'} dBTP · LRA{' '}
                  {bestDspTrack?.metrics.loudnessRangeLu.toFixed(1) ?? '0.0'}
                </div>
              </div>

              {referenceTrack && bestAttenuationTrack?.referenceComparison ? (
                <div className="border border-slate-800 bg-[#111622] rounded-lg p-4">
                  <div className="text-xs text-slate-400">Tłumienie wokalu vs Oryginał</div>
                  <div className="text-2xl font-mono tabular-nums font-semibold text-emerald-400 mt-1">
                    {bestAttenuationTrack.referenceComparison.vocalAttenuationDb.toFixed(1)}
                    <span className="text-xs text-slate-500 ml-1.5">dB</span>
                  </div>
                  <div className="text-xs text-slate-400 truncate mt-1">
                    Indeks wycieku: {bestAttenuationTrack.referenceComparison.vocalBleedIndex}/100
                  </div>
                </div>
              ) : (
                <div className="border border-slate-800 bg-[#111622] rounded-lg p-4">
                  <div className="text-xs text-slate-400">Najczystsze miejsce pod wokal</div>
                  <div className="text-2xl font-mono tabular-nums font-semibold text-slate-100 mt-1">
                    {lowestVocalCenter.toFixed(1)}
                    <span className="text-xs text-slate-500 ml-1.5">% w środku</span>
                  </div>
                  <div className="text-xs text-slate-400 mt-1">
                    Mniej w 0.8–3.5 kHz = więcej miejsca na mikrofon
                  </div>
                </div>
              )}

              <div className="border border-slate-800 bg-[#111622] rounded-lg p-4">
                <div className="text-xs text-slate-400">Tempo, tonacja i faza PA</div>
                <div className="text-2xl font-mono tabular-nums font-semibold text-slate-100 mt-1">
                  {bestDspTrack?.metrics.bpm ?? 120}
                  <span className="text-xs text-slate-500 ml-1.5">
                    BPM · {bestDspTrack?.metrics.camelotKey}
                  </span>
                </div>
                <div
                  className={`text-xs mt-1 ${
                    totalClipped > 0 ? 'text-amber-400' : 'text-emerald-400'
                  }`}
                >
                  Faza basu r={bestLowEndMono.toFixed(2)} ·{' '}
                  {totalClipped > 0 ? `${totalClipped} przesterów` : '0 przesterów'}
                </div>
              </div>
            </section>

            {/* Spectrum/Spectrogram (8 cols) + Radar (4 cols) */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
              <div className="lg:col-span-8">
                <SpectrumVisualizer
                  tracks={tracks}
                  referenceTrack={referenceTrack}
                  hiddenTrackIds={hiddenTrackIds}
                  onToggleTrackVisibility={handleToggleVisibility}
                />
              </div>
              <div className="lg:col-span-4">
                <AcousticRadar tracks={tracks} hiddenTrackIds={hiddenTrackIds} />
              </div>
            </div>

            {/* ZONE 3: Synchronized A/B Player + LRC Rehearsal Mode */}
            <AbPlayerDeck
              tracks={tracks}
              referenceTrack={referenceTrack}
              activeTrackId={activeTrackId}
              onSelectTrack={setActiveTrackId}
              lrcText={lrcText}
              onChangeLrcText={setLrcText}
            />

            {/* ZONE 4: Detailed Matrix + Stage WAV Export + Gemini Listening */}
            <ComparisonMatrix tracks={tracks} referenceTrack={referenceTrack} />

            <VerdictPanel
              tracks={tracks}
              referenceTrack={referenceTrack}
              aiReport={aiReport}
              aiLoading={aiLoading}
              aiError={aiError}
              onRunAiAnalysis={handleRunAiAnalysis}
            />
          </>
        )}
      </main>
    </div>
  );
}
