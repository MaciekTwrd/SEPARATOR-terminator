import React, { useEffect, useRef, useState } from 'react';
import { Download, Loader2, Scissors, Sliders, Upload } from 'lucide-react';
import { analyzeAudioBuffer, audioBufferToWavBlob, extractExcerptWavBase64 } from '../lib/audioAnalyzer';
import { separateVocalLocallyFallback } from '../lib/stageExporter';
import type { MvsepJobState, MvsepRecommendation } from '../types/audio';

const MAX_CLIENT_UPLOAD_BYTES = 120 * 1024 * 1024;

interface SeparatorPanelProps {
  onSeparationComplete: (params: {
    originalFile: File;
    originalBuffer: AudioBuffer;
    instrumentalFile: File;
    instrumentalBuffer: AudioBuffer;
    sourceLabel: string;
  }) => void;
}

export const SeparatorPanel: React.FC<SeparatorPanelProps> = ({ onSeparationComplete }) => {
  const [sourceFile, setSourceFile] = useState<File | null>(null);
  const [sourceBuffer, setSourceBuffer] = useState<AudioBuffer | null>(null);
  const [sourceSummary, setSourceSummary] = useState<{
    bpm: number;
    musicalKey: string;
    camelotKey: string;
    integratedLufs: number;
    centerVocalBandPct: number;
  } | null>(null);

  const [job, setJob] = useState<MvsepJobState>({ status: 'idle' });
  const [hasServerKey, setHasServerKey] = useState<boolean | null>(null);
  const [localResultBlob, setLocalResultBlob] = useState<{ url: string; fileName: string } | null>(
    null
  );

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const sessionSeqRef = useRef<number>(0);
  const abortRef = useRef<AbortController | null>(null);
  const localUrlRef = useRef<string | null>(null);

  const cancelInFlight = () => {
    sessionSeqRef.current += 1;
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
  };

  useEffect(() => {
    let active = true;
    fetch('/api/mvsep/capabilities')
      .then((r) => r.json())
      .then((d: { hasServerKey?: boolean }) => {
        if (active) setHasServerKey(Boolean(d.hasServerKey));
      })
      .catch(() => {
        if (active) setHasServerKey(false);
      });
    return () => {
      active = false;
      cancelInFlight();
      if (localUrlRef.current) {
        URL.revokeObjectURL(localUrlRef.current);
        localUrlRef.current = null;
      }
    };
  }, []);

  const replaceResultBlob = (url: string, fileName: string) => {
    if (localUrlRef.current) {
      URL.revokeObjectURL(localUrlRef.current);
    }
    localUrlRef.current = url;
    setLocalResultBlob({ url, fileName });
  };

  const handleSelectSong = async (file: File) => {
    cancelInFlight();
    const mySeq = sessionSeqRef.current;

    if (localUrlRef.current) {
      URL.revokeObjectURL(localUrlRef.current);
      localUrlRef.current = null;
      setLocalResultBlob(null);
    }

    if (file.size > MAX_CLIENT_UPLOAD_BYTES) {
      setSourceFile(null);
      setSourceBuffer(null);
      setSourceSummary(null);
      setJob({
        status: 'error',
        error: 'Wybrany plik przekracza maksymalny limit 120 MB.',
      });
      return;
    }

    setSourceFile(file);
    setSourceBuffer(null);
    setSourceSummary(null);
    setJob({ status: 'analyzing', message: 'Dekodowanie utworu i analiza profilu pod MVSEP...' });

    const ctx = new AudioContext();
    try {
      const buf = await ctx.decodeAudioData((await file.arrayBuffer()).slice(0));
      if (mySeq !== sessionSeqRef.current) return;
      const { metrics } = analyzeAudioBuffer(buf);
      setSourceBuffer(buf);
      setSourceSummary({
        bpm: metrics.bpm,
        musicalKey: metrics.musicalKey,
        camelotKey: metrics.camelotKey,
        integratedLufs: metrics.integratedLufs,
        centerVocalBandPct: metrics.centerVocalBandPct,
      });
      setJob({ status: 'idle' });
    } catch (err: unknown) {
      if (mySeq !== sessionSeqRef.current) return;
      setJob({
        status: 'error',
        error:
          err instanceof Error
            ? `Nie udało się zdekodować pliku audio (${err.message}).`
            : 'Nie udało się zdekodować pliku audio.',
      });
    } finally {
      await ctx.close();
    }
  };

  const handleRunMvsep = async () => {
    if (!sourceFile || !sourceBuffer) return;
    cancelInFlight();
    const mySeq = sessionSeqRef.current;
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    setJob({
      status: 'uploading',
      message: 'Analiza AI doboru modelu na mvsep.com i przesyłanie utworu...',
    });

    try {
      const { metrics, excerptStartSec, excerptEndSec } = analyzeAudioBuffer(sourceBuffer);
      const excerptWavBase64 = await extractExcerptWavBase64(
        sourceBuffer,
        excerptStartSec,
        excerptEndSec
      );
      if (mySeq !== sessionSeqRef.current) return;

      const form = new FormData();
      form.append('audiofile', sourceFile);
      form.append('excerptWavBase64', excerptWavBase64);
      form.append(
        'dspMeta',
        JSON.stringify({
          bpm: metrics.bpm,
          musicalKey: metrics.musicalKey,
          durationSec: metrics.durationSec,
          sampleRate: metrics.sampleRate,
          channels: metrics.channels,
          integratedLufs: metrics.integratedLufs,
          crestFactorDb: metrics.crestFactorDb,
          centerVocalBandPct: metrics.centerVocalBandPct,
          stereoWidthPct: metrics.stereoWidthPct,
        })
      );

      const resp = await fetch('/api/mvsep/recommend-and-start', {
        method: 'POST',
        body: form,
        signal: ctrl.signal,
      });
      const json = (await resp.json()) as {
        hash?: string;
        recommendation?: MvsepRecommendation;
        code?: string;
        error?: string;
      };
      if (mySeq !== sessionSeqRef.current) return;

      if (!resp.ok || !json.hash) {
        setJob({
          status: 'error',
          error: json.error || 'Nie udało się uruchomić separacji na mvsep.com.',
          hasServerKey: json.code === 'MVSEP_KEY_MISSING' ? false : undefined,
        });
        return;
      }

      const recommendation = json.recommendation;
      const jobHash = json.hash;
      setJob({
        status: 'waiting',
        hash: jobHash,
        recommendation,
        message: 'Zadanie przyjęte w kolejce MVSEP. Oczekiwanie na wolny serwer GPU...',
      });

      const poll = async () => {
        if (mySeq !== sessionSeqRef.current) return;
        try {
          const stResp = await fetch(`/api/mvsep/status?hash=${encodeURIComponent(jobHash)}`, {
            signal: ctrl.signal,
          });
          const stJson = (await stResp.json()) as {
            status?: string;
            message?: string;
            finishedChunks?: number;
            allChunks?: number;
            instrumentalFile?: { url: string; name: string } | null;
            error?: string;
          };
          if (mySeq !== sessionSeqRef.current) return;

          if (!stResp.ok) {
            throw new Error(stJson.error || 'Błąd odpytywania statusu MVSEP.');
          }

          if (stJson.status === 'failed') {
            throw new Error(stJson.message || 'Zadanie separacji na mvsep.com zakończyło się błędem.');
          }

          if (stJson.status === 'done' && stJson.instrumentalFile?.url) {
            const proxyUrl = `/api/mvsep/download?url=${encodeURIComponent(stJson.instrumentalFile.url)}`;
            setJob({
              status: 'processing',
              hash: jobHash,
              recommendation,
              message: 'Pobieranie odseparowanego instrumentalu z MVSEP do analizy...',
            });

            const dlResp = await fetch(proxyUrl, { signal: ctrl.signal });
            if (!dlResp.ok) {
              throw new Error('Nie udało się pobrać pliku wynikowego z MVSEP.');
            }
            const blob = await dlResp.blob();
            if (mySeq !== sessionSeqRef.current) return;

            const baseName = sourceFile.name.replace(/\.[^/.]+$/, '');
            const instFileName = `${baseName} [MVSEP - ${recommendation?.modelName || 'Instrumental'}].wav`;
            const instFile = new File([blob], instFileName, {
              type: blob.type || 'audio/wav',
            });

            const decodeCtx = new AudioContext();
            try {
              const instBuffer = await decodeCtx.decodeAudioData((await blob.arrayBuffer()).slice(0));
              if (mySeq !== sessionSeqRef.current) return;

              const localUrl = URL.createObjectURL(blob);
              replaceResultBlob(localUrl, instFileName);
              setJob({
                status: 'done',
                hash: jobHash,
                recommendation,
                downloadUrl: localUrl,
                fileName: instFileName,
                message: 'Separacja ukończona. Instrumental dodano do sesji i jest gotowy do pobrania.',
              });

              onSeparationComplete({
                originalFile: sourceFile,
                originalBuffer: sourceBuffer,
                instrumentalFile: instFile,
                instrumentalBuffer: instBuffer,
                sourceLabel: `MVSEP: ${recommendation?.modelName || 'Auto'}`,
              });
            } finally {
              await decodeCtx.close();
            }
            return;
          }

          const chunkNote =
            typeof stJson.finishedChunks === 'number' && typeof stJson.allChunks === 'number'
              ? ` (${stJson.finishedChunks}/${stJson.allChunks})`
              : '';
          setJob({
            status: stJson.status === 'processing' ? 'processing' : 'waiting',
            hash: jobHash,
            recommendation,
            message:
              stJson.status === 'processing'
                ? `Przetwarzanie na serwerze MVSEP${chunkNote}...`
                : `W kolejce MVSEP${chunkNote}...`,
          });

          pollTimerRef.current = window.setTimeout(poll, 3500);
        } catch (err: unknown) {
          if (mySeq !== sessionSeqRef.current || (err instanceof DOMException && err.name === 'AbortError')) {
            return;
          }
          setJob({
            status: 'error',
            hash: jobHash,
            recommendation,
            error: err instanceof Error ? err.message : 'Błąd podczas pobierania wyniku MVSEP.',
          });
        }
      };

      pollTimerRef.current = window.setTimeout(poll, 3000);
    } catch (err: unknown) {
      if (mySeq !== sessionSeqRef.current || (err instanceof DOMException && err.name === 'AbortError')) {
        return;
      }
      setJob({
        status: 'error',
        error: err instanceof Error ? err.message : 'Nieznany błąd podczas wysyłki do MVSEP.',
      });
    }
  };

  const handleRunLocalFallback = async () => {
    if (!sourceFile || !sourceBuffer) return;
    cancelInFlight();
    const mySeq = sessionSeqRef.current;

    setJob({
      status: 'processing',
      message: 'Przetwarzanie awaryjnego podglądu lokalnego (Mid-Side DSP)...',
    });

    try {
      const instBuffer = await separateVocalLocallyFallback(sourceBuffer);
      if (mySeq !== sessionSeqRef.current) return;

      const wavBlob = audioBufferToWavBlob(instBuffer);
      const baseName = sourceFile.name.replace(/\.[^/.]+$/, '');
      const instFileName = `${baseName} [Lokalny Mid-Side DSP].wav`;
      const instFile = new File([wavBlob], instFileName, { type: 'audio/wav' });
      const localUrl = URL.createObjectURL(wavBlob);

      replaceResultBlob(localUrl, instFileName);

      setJob({
        status: 'done',
        downloadUrl: localUrl,
        fileName: instFileName,
        message:
          'Wygenerowano awaryjny instrumental lokalnie (Mid-Side DSP) i dodano do analizy.',
      });

      onSeparationComplete({
        originalFile: sourceFile,
        originalBuffer: sourceBuffer,
        instrumentalFile: instFile,
        instrumentalBuffer: instBuffer,
        sourceLabel: 'Lokalny Mid-Side DSP',
      });
    } catch (err: unknown) {
      if (mySeq !== sessionSeqRef.current) return;
      setJob({
        status: 'error',
        error: err instanceof Error ? err.message : 'Błąd lokalnego separatora DSP.',
      });
    }
  };

  const isBusy =
    job.status === 'analyzing' ||
    job.status === 'uploading' ||
    job.status === 'waiting' ||
    job.status === 'processing';

  return (
    <section
      id="separator"
      className="border border-slate-800 bg-[#111622] rounded-lg p-5 h-full flex flex-col justify-between gap-4"
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="audio/*,.wav,.flac,.mp3,.ogg,.m4a,.aac"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void handleSelectSong(f);
          e.target.value = '';
        }}
      />

      <div className="space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-100 tracking-tight">
              Separator wokalu (MVSEP.com)
            </h2>
            <p className="text-xs text-slate-400 mt-0.5 leading-relaxed">
              Wgraj pełny utwór z wokalem. Dobierzemy 1 optymalny algorytm MVSEP lub podgląd lokalny Mid-Side.
            </p>
          </div>
        </div>

        <div className="text-xs font-mono text-slate-400">
          {hasServerKey === true
            ? 'Status API: Skonfigurowane (MVSEP_API_KEY)'
            : hasServerKey === false
              ? 'Brak MVSEP_API_KEY — aktywny tryb lokalny Mid-Side'
              : 'Sprawdzanie konfiguracji MVSEP...'}
        </div>

        <div className="border border-slate-800 bg-[#0D121B] rounded-lg p-4 space-y-3">
          {!sourceFile ? (
            <div className="space-y-3 text-center py-2">
              <div className="text-xs text-slate-400">
                Obsługiwane formaty: WAV, FLAC, MP3, OGG, M4A (do 120 MB).
              </div>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded bg-cyan-500 hover:bg-cyan-400 text-slate-950 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>Wgraj utwór do separacji</span>
              </button>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-sm font-medium text-slate-100 truncate">{sourceFile.name}</div>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => fileInputRef.current?.click()}
                    className="px-2.5 py-1 text-xs font-medium rounded border border-slate-700 text-slate-300 hover:text-slate-100 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    Zmień
                  </button>
                </div>
                {sourceSummary && (
                  <div className="flex flex-wrap items-center gap-1.5 text-xs font-mono tabular-nums text-slate-400">
                    <span>{sourceSummary.bpm} BPM</span>
                    <span aria-hidden="true">·</span>
                    <span>
                      {sourceSummary.musicalKey} ({sourceSummary.camelotKey})
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>{sourceSummary.integratedLufs.toFixed(1)} LUFS</span>
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={isBusy || !sourceBuffer}
                  onClick={() => void handleRunMvsep()}
                  className="flex-1 flex items-center justify-center gap-2 px-3.5 py-2 text-xs font-semibold rounded bg-cyan-500 hover:bg-cyan-400 disabled:opacity-50 text-slate-950 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {isBusy ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Scissors className="w-3.5 h-3.5" />
                  )}
                  <span>Odseparuj MVSEP</span>
                </button>

                <button
                  type="button"
                  disabled={isBusy || !sourceBuffer}
                  onClick={() => void handleRunLocalFallback()}
                  className="flex-1 flex items-center justify-center gap-2 px-3 py-2 text-xs font-medium rounded border border-slate-700 bg-[#111622] hover:border-slate-500 disabled:opacity-50 text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Sliders className="w-3.5 h-3.5" />
                  <span>Podgląd Mid-Side</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Progress / Recommendation / Download */}
      <div className="space-y-2.5">
        {job.recommendation && (
          <div className="border border-slate-800 bg-[#0D121B] rounded-lg p-3.5 space-y-1 text-xs">
            <div className="font-semibold text-cyan-300">
              Model MVSEP: {job.recommendation.modelName} (ID {job.recommendation.sepType})
            </div>
            <p className="text-slate-300 leading-relaxed">{job.recommendation.rationale}</p>
          </div>
        )}

        {job.message && job.status !== 'error' && (
          <div className="flex flex-wrap items-center justify-between gap-3 border border-slate-800 bg-[#0D1624] rounded-lg px-3.5 py-2.5 text-xs text-slate-200">
            <div className="flex items-center gap-2 min-w-0">
              {isBusy && <Loader2 className="w-4 h-4 animate-spin text-cyan-400 shrink-0" />}
              <span className="leading-snug">{job.message}</span>
            </div>

            {job.status === 'done' && localResultBlob && (
              <a
                href={localResultBlob.url}
                download={localResultBlob.fileName}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold transition-colors whitespace-nowrap shrink-0"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Pobierz WAV</span>
              </a>
            )}
          </div>
        )}

        {job.status === 'error' && job.error && (
          <div className="border border-rose-500/40 bg-rose-500/10 rounded-lg p-3.5 space-y-2 text-xs text-rose-200">
            <div className="font-semibold">Błąd separacji</div>
            <p>{job.error}</p>
            {sourceBuffer && (
              <button
                type="button"
                onClick={() => void handleRunLocalFallback()}
                className="px-3 py-1.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-100 font-medium transition-colors cursor-pointer"
              >
                Uruchom podgląd lokalny (Mid-Side DSP)
              </button>
            )}
          </div>
        )}
      </div>
    </section>
  );
};
