import React, { useEffect, useState } from 'react';
import { Award, CheckSquare, Download, Ear, Loader2, Square } from 'lucide-react';
import { exportStageMasterWav } from '../lib/stageExporter';
import type {
  AiComparisonReport,
  AnalyzedTrack,
  ReferenceTrack,
  StageExportProfile,
} from '../types/audio';

interface VerdictPanelProps {
  tracks: AnalyzedTrack[];
  referenceTrack: ReferenceTrack | null;
  aiReport: AiComparisonReport | null;
  aiLoading: boolean;
  aiError: string | null;
  onRunAiAnalysis: () => void;
}

const EXPORT_PROFILES: Array<{
  id: StageExportProfile;
  title: string;
  subtitle: string;
}> = [
  {
    id: 'pa_large',
    title: 'Duża scena PA',
    subtitle: 'Zwrotnica LR4 <120 Hz mono + korekcja fazy basu + kieszeń -2 dB @ 2.5 kHz + limit -1 dBTP',
  },
  {
    id: 'karaoke',
    title: 'Karaoke',
    subtitle: 'Pełne stereo + łagodna kieszeń pod wokal (-1.5 dB) + bezpieczny szczyt -1.0 dBTP',
  },
  {
    id: 'raw',
    title: 'Bez zmian',
    subtitle: 'Czysty eksport WAV 16-bit bez korekcji EQ, fazy ani zmiany głośności',
  },
];

export const VerdictPanel: React.FC<VerdictPanelProps> = ({
  tracks,
  referenceTrack,
  aiReport,
  aiLoading,
  aiError,
  onRunAiAnalysis,
}) => {
  const sortedByDsp = [...tracks].sort((a, b) => b.metrics.technicalScore - a.metrics.technicalScore);
  const dspWinner = sortedByDsp[0];
  const dspRunnerUp = sortedByDsp[1];

  const [exportTrackId, setExportTrackId] = useState<string>(dspWinner?.id ?? '');
  const [fixBassPhase, setFixBassPhase] = useState<boolean>(true);
  const [exportingProfile, setExportingProfile] = useState<StageExportProfile | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  // Sync default export track ONLY when AI report arrives or when active track is removed
  useEffect(() => {
    if (aiReport?.winnerTrackId && tracks.some((t) => t.id === aiReport.winnerTrackId)) {
      setExportTrackId(aiReport.winnerTrackId);
    }
  }, [aiReport]);

  useEffect(() => {
    if (dspWinner && !tracks.some((t) => t.id === exportTrackId)) {
      setExportTrackId(dspWinner.id);
    }
  }, [tracks, dspWinner, exportTrackId]);

  if (tracks.length === 0 || !dspWinner) return null;

  const targetExportTrack = tracks.find((t) => t.id === exportTrackId) ?? dspWinner;

  const handleExportProfile = async (profile: StageExportProfile) => {
    setExportingProfile(profile);
    setExportError(null);
    try {
      const blob = await exportStageMasterWav(targetExportTrack.buffer, profile, {
        fixBassPhase,
      });
      const url = URL.createObjectURL(blob);
      const suffix =
        profile === 'pa_large'
          ? 'Scena-PA'
          : profile === 'karaoke'
            ? 'Karaoke'
            : 'Oryginal-WAV';
      const a = document.createElement('a');
      a.href = url;
      a.download = `${targetExportTrack.name} [${suffix}].wav`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch (err: unknown) {
      setExportError(
        err instanceof Error ? err.message : 'Nie udało się wyrenderować pliku WAV.'
      );
    } finally {
      setExportingProfile(null);
    }
  };

  return (
    <section id="werdykt" className="border border-slate-800 bg-[#111622] rounded-lg p-6 space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800 pb-5">
        <div>
          <h2 className="text-lg font-semibold text-slate-100 tracking-tight">
            Werdykt do śpiewania na żywo, karaoke i eksport WAV
          </h2>
          <p className="text-xs text-slate-400 mt-1 max-w-2xl">
            Ranking sceniczny uwzględniający przestrzeń pod mikrofon, fazę mono PA, LUFS i True Peak
            {referenceTrack ? ', tłumienie wokalu względem Oryginału' : ''} oraz opcjonalny odsłuch AI.
          </p>
        </div>

        <button
          type="button"
          onClick={onRunAiAnalysis}
          disabled={aiLoading || tracks.length === 0}
          className="flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded bg-cyan-500 hover:bg-cyan-400 disabled:opacity-50 disabled:cursor-not-allowed text-slate-950 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          {aiLoading ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>Trwa odsłuch sceniczny AI...</span>
            </>
          ) : (
            <>
              <Ear className="w-4 h-4" />
              <span>
                {aiReport ? 'Powtórz odsłuch AI (Scena / Karaoke)' : 'Uruchom odsłuch AI (Scena / Karaoke)'}
              </span>
            </>
          )}
        </button>
      </div>

      {/* DSP Quantitative Winner */}
      <div className="border border-slate-800 bg-[#0D121B] rounded-lg p-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-xs font-mono text-cyan-400">
              <Award className="w-4 h-4 shrink-0" />
              <span>Najlepszy podkład na żywo / karaoke (pomiary DSP)</span>
            </div>
            <h3 className="text-xl font-semibold text-slate-100">{dspWinner.name}</h3>
            <p className="text-sm text-slate-300 leading-relaxed max-w-3xl">
              {tracks.length > 1 && dspRunnerUp ? (
                <>
                  Uzyskała najwyższy wynik sceniczny{' '}
                  <span className="font-mono tabular-nums text-cyan-300 font-semibold">
                    {dspWinner.metrics.technicalScore}/100
                  </span>{' '}
                  (przewaga{' '}
                  <span className="font-mono tabular-nums">
                    +{dspWinner.metrics.technicalScore - dspRunnerUp.metrics.technicalScore} pkt
                  </span>{' '}
                  nad „{dspRunnerUp.name}”). Głośność{' '}
                  <span className="font-mono tabular-nums">
                    {dspWinner.metrics.integratedLufs.toFixed(1)} LUFS
                  </span>
                  , True Peak{' '}
                  <span className="font-mono tabular-nums">
                    {dspWinner.metrics.truePeakDb.toFixed(1)} dBTP
                  </span>
                  , tempo <span className="font-mono tabular-nums">{dspWinner.metrics.bpm} BPM</span> (
                  {dspWinner.metrics.musicalKey})
                  {dspWinner.referenceComparison ? (
                    <>
                      , tłumienie wokalu{' '}
                      <span className="font-mono tabular-nums">
                        {dspWinner.referenceComparison.vocalAttenuationDb.toFixed(1)} dB
                      </span>
                    </>
                  ) : null}
                  .
                </>
              ) : (
                <>
                  Ocena sceniczna DSP:{' '}
                  <span className="font-mono tabular-nums text-cyan-300 font-semibold">
                    {dspWinner.metrics.technicalScore}/100
                  </span>{' '}
                  ({dspWinner.metrics.integratedLufs.toFixed(1)} LUFS ·{' '}
                  {dspWinner.metrics.truePeakDb.toFixed(1)} dBTP · {dspWinner.metrics.bpm} BPM).
                </>
              )}
            </p>
          </div>

          <div className="text-right font-mono tabular-nums shrink-0">
            <div className="text-3xl font-bold text-cyan-300">{dspWinner.metrics.technicalScore}</div>
            <div className="text-xs text-slate-500">PKT SCENA / 100</div>
          </div>
        </div>
      </div>

      {/* 1-Click Stage WAV Export Profiles */}
      <div className="border border-slate-800 bg-[#0D121B] rounded-lg p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">
              Eksport gotowego podkładu WAV na scenę (1 kliknięcie)
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Wybierz wersję oraz gotowy profil optymalizacji pod nagłośnienie estradowe lub karaoke.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => setFixBassPhase((v) => !v)}
              className={`flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                fixBassPhase
                  ? 'border-cyan-500/50 bg-cyan-500/10 text-cyan-300'
                  : 'border-slate-700 bg-[#111622] text-slate-400 hover:text-slate-200'
              }`}
            >
              {fixBassPhase ? (
                <CheckSquare className="w-3.5 h-3.5 shrink-0" />
              ) : (
                <Square className="w-3.5 h-3.5 shrink-0" />
              )}
              <span>Korekcja fazy basu PA</span>
            </button>

            <select
              value={targetExportTrack.id}
              onChange={(e) => setExportTrackId(e.target.value)}
              aria-label="Wybierz ścieżkę do eksportu"
              className="rounded border border-slate-700 bg-[#111622] px-3 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-cyan-500 max-w-[260px]"
            >
              {tracks.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name} ({t.metrics.technicalScore}/100)
                </option>
              ))}
            </select>
          </div>
        </div>

        {targetExportTrack.metrics.phasePolarityInverted && (
          <div className="text-xs text-amber-300 font-mono">
            Wykryto odwróconą fazę basu w „{targetExportTrack.name}” — korekcja fazy przy eksporcie automatycznie odzyska pełny bas na PA.
          </div>
        )}

        {exportError && (
          <div className="border border-rose-500/40 bg-rose-500/10 rounded p-3 text-xs text-rose-200">
            {exportError}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {EXPORT_PROFILES.map((prof) => {
            const isExporting = exportingProfile === prof.id;
            return (
              <button
                key={prof.id}
                type="button"
                disabled={exportingProfile !== null}
                onClick={() => void handleExportProfile(prof.id)}
                className="border border-slate-800 hover:border-cyan-500/60 bg-[#111622] rounded-lg p-3.5 text-left transition-colors flex flex-col justify-between gap-3 cursor-pointer disabled:opacity-60"
              >
                <div>
                  <div className="flex items-center justify-between gap-2 text-xs font-semibold text-slate-100">
                    <span>{prof.title}</span>
                    {isExporting ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-cyan-400 shrink-0" />
                    ) : (
                      <Download className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                    )}
                  </div>
                  <p className="text-[11px] text-slate-400 mt-1 leading-relaxed">{prof.subtitle}</p>
                </div>
                <span className="text-[11px] font-mono text-cyan-300">
                  {isExporting ? 'Renderowanie WAV...' : 'Pobierz WAV'}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* AI Error Banner */}
      {aiError && (
        <div className="border border-rose-500/40 bg-rose-500/10 rounded-lg p-4 text-xs text-rose-200">
          <div className="font-semibold mb-1">Nie udało się ukończyć odsłuchu AI</div>
          <p className="text-rose-200/90">{aiError}</p>
        </div>
      )}

      {/* Gemini Perceptual Listening Report */}
      {aiReport && (
        <div className="space-y-5 pt-2">
          <div className="border border-emerald-500/30 bg-[#0D1819] rounded-lg p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-mono text-emerald-400">
                <Award className="w-4 h-4 shrink-0" />
                <span>Najlepsza wersja na żywo i karaoke według odsłuchu AI</span>
              </div>
              <span className="text-xs font-mono text-slate-400">
                Oceniono: {aiReport.ranking.length} wersji{referenceTrack ? ' (z Oryginałem)' : ''}
              </span>
            </div>

            <h3 className="text-xl font-semibold text-slate-100">{aiReport.winnerTrackName}</h3>
            <p className="text-sm text-slate-200 leading-relaxed">{aiReport.executiveSummary}</p>
            <p className="text-xs text-slate-300 leading-relaxed border-t border-slate-800/80 pt-3">
              {aiReport.detailedComparison}
            </p>
            <div className="text-xs text-emerald-300 font-medium pt-1">
              Rekomendacja sceniczna: {aiReport.recommendation}
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {aiReport.tracks.map((item) => {
              const isWinner = item.trackId === aiReport.winnerTrackId;
              return (
                <div
                  key={item.trackId}
                  className={`border rounded-lg p-4 space-y-3 bg-[#0D121B] ${
                    isWinner ? 'border-emerald-500/40' : 'border-slate-800'
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h4 className="text-sm font-semibold text-slate-100 truncate">
                        {item.trackName}
                      </h4>
                      {item.bestUseCase && (
                        <div className="text-xs text-slate-400 mt-0.5">{item.bestUseCase}</div>
                      )}
                    </div>
                    <span className="font-mono tabular-nums text-sm font-semibold text-cyan-300 shrink-0">
                      {item.overallPerceptualScore}/100
                    </span>
                  </div>

                  <div className="grid grid-cols-3 gap-2 text-xs border-y border-slate-800/80 py-2.5 font-mono tabular-nums">
                    <div>
                      <div className="text-slate-500 text-[11px]">Brak wokalu</div>
                      <div className="text-slate-100 font-semibold">{item.vocalBleedScore}/10</div>
                    </div>
                    <div>
                      <div className="text-slate-500 text-[11px]">Bezpieczeństwo PA</div>
                      <div className="text-slate-100 font-semibold">
                        {item.separationArtifactsScore}/10
                      </div>
                    </div>
                    <div>
                      <div className="text-slate-500 text-[11px]">Puls i miejsce</div>
                      <div className="text-slate-100 font-semibold">
                        {item.instrumentClarityScore}/10
                      </div>
                    </div>
                  </div>

                  <div className="space-y-1.5 text-xs text-slate-300">
                    <p>
                      <span className="text-slate-400 font-medium">Kolizja z mikrofonem / wokal:</span>{' '}
                      {item.vocalBleedNotes}
                    </p>
                    <p>
                      <span className="text-slate-400 font-medium">Zachowanie na PA / artefakty:</span>{' '}
                      {item.artifactsNotes}
                    </p>
                    <p>
                      <span className="text-slate-400 font-medium">Rytm i prowadzenie wokalisty:</span>{' '}
                      {item.clarityNotes}
                    </p>
                  </div>

                  <div className="grid grid-cols-2 gap-3 pt-1 text-xs">
                    <div>
                      <div className="text-emerald-400 font-medium mb-1">Plusy na scenę</div>
                      <ul className="space-y-0.5 text-slate-300">
                        {item.pros.map((p, i) => (
                          <li key={i}>+ {p}</li>
                        ))}
                      </ul>
                    </div>
                    <div>
                      <div className="text-amber-400 font-medium mb-1">Ryzyka na żywo</div>
                      <ul className="space-y-0.5 text-slate-300">
                        {item.cons.map((c, i) => (
                          <li key={i}>− {c}</li>
                        ))}
                      </ul>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
};
