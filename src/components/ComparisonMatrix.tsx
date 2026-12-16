import React from 'react';
import { AlertTriangle, Check } from 'lucide-react';
import type { AnalyzedTrack, ReferenceTrack } from '../types/audio';

interface ComparisonMatrixProps {
  tracks: AnalyzedTrack[];
  referenceTrack: ReferenceTrack | null;
}

interface MetricRow {
  label: string;
  unit: string;
  getValue: (t: AnalyzedTrack) => number | string | null;
  format: (v: number | string | null) => string;
  bestMode: 'max' | 'min' | 'ideal_crest' | 'ideal_peak' | 'ideal_lufs' | 'none';
  hint: string;
  requiresRef?: boolean;
}

const ROWS: MetricRow[] = [
  {
    label: 'Ocena sceniczna / karaoke DSP',
    unit: '/ 100',
    getValue: (t) => t.metrics.technicalScore,
    format: (v) => String(v ?? '—'),
    bestMode: 'max',
    hint: 'Wynik ważony pod śpiew na żywo (przestrzeń na głos, faza PA, puls, True Peak)',
  },
  {
    label: 'Tłumienie wokalu vs Oryginał',
    unit: 'dB',
    getValue: (t) => t.referenceComparison?.vocalAttenuationDb ?? null,
    format: (v) => (typeof v === 'number' ? v.toFixed(1) : '—'),
    bestMode: 'max',
    hint: 'Wyższa wartość = skuteczniej usunięty wokal z kanału centralnego (300 Hz – 4 kHz)',
    requiresRef: true,
  },
  {
    label: 'Indeks wycieku wokalu vs Oryginał',
    unit: '/ 100',
    getValue: (t) => t.referenceComparison?.vocalBleedIndex ?? null,
    format: (v) => (v !== null ? String(v) : '—'),
    bestMode: 'min',
    hint: 'Niższy wynik oznacza mniej resztek oryginalnego głosu kolidujących z mikrofonem',
    requiresRef: true,
  },
  {
    label: 'Zachowanie instrumentów vs Oryginał',
    unit: '%',
    getValue: (t) => t.referenceComparison?.instrumentalRetentionPct ?? null,
    format: (v) => (v !== null ? String(v) : '—'),
    bestMode: 'max',
    hint: 'Stopień zachowania basu i pasm akompaniamentu bez „wydrążenia” podkładu',
    requiresRef: true,
  },
  {
    label: 'Głośność zintegrowana (ITU-R BS.1770)',
    unit: 'LUFS',
    getValue: (t) => t.metrics.integratedLufs,
    format: (v) => (typeof v === 'number' ? v.toFixed(1) : '—'),
    bestMode: 'ideal_lufs',
    hint: 'Optymalnie ok. -14 LUFS dla równej głośności podkładów podczas koncertu i karaoke',
  },
  {
    label: 'True Peak (nadpróbkowanie 4×)',
    unit: 'dBTP',
    getValue: (t) => t.metrics.truePeakDb,
    format: (v) => (typeof v === 'number' ? v.toFixed(1) : '—'),
    bestMode: 'ideal_peak',
    hint: 'Bezpiecznie <= -1.0 dBTP chroni przed przesterowaniem międzypróbkowym na DAC i PA',
  },
  {
    label: 'Tempo i tonacja (BPM / Skala)',
    unit: '',
    getValue: (t) => `${t.metrics.bpm} BPM · ${t.metrics.musicalKey} (${t.metrics.camelotKey})`,
    format: (v) => String(v ?? '—'),
    bestMode: 'none',
    hint: 'Tempo wykryte w głównym refrenie/zwrotce oraz skala harmoniczna Camelot',
  },
  {
    label: 'Zagęszczenie w paśmie wokalu (Mid)',
    unit: '%',
    getValue: (t) => t.metrics.centerVocalBandPct,
    format: (v) => (typeof v === 'number' ? v.toFixed(1) : '—'),
    bestMode: 'min',
    hint: 'Niższy udział środka (0.8–3.5 kHz) w kanale centralnym = więcej miejsca na mikrofon',
  },
  {
    label: 'Pogłos / ogon wokalny (300 Hz–4 kHz)',
    unit: '/ 100',
    getValue: (t) => t.metrics.vocalReverbTailIndex,
    format: (v) => String(v ?? '—'),
    bestMode: 'min',
    hint: 'Niższa wartość oznacza czysty, zwarty podkład bez pogłosowych resztek po wokalu',
  },
  {
    label: 'Korelacja fazy basu Mono PA (20–200 Hz)',
    unit: 'r',
    getValue: (t) => t.metrics.lowEndMonoCorrelation,
    format: (v) => (typeof v === 'number' ? v.toFixed(2) : '—'),
    bestMode: 'max',
    hint: 'Blisko +1.00 = mocny bas na PA; wartości ujemne oznaczają odwrócenie fazy L/R',
  },
  {
    label: 'Strata głośności przy sumie Mono (PA)',
    unit: 'dB',
    getValue: (t) => t.metrics.monoLossDb,
    format: (v) => (typeof v === 'number' ? v.toFixed(1) : '—'),
    bestMode: 'min',
    hint: 'Powyżej 2.5 dB instrumenty znikają lub brzmią pusto na głośnikach estradowych mono',
  },
  {
    label: 'Impuls rytmiczny (Transient Punch)',
    unit: 'dB',
    getValue: (t) => t.metrics.transientPunchDb,
    format: (v) => (typeof v === 'number' ? v.toFixed(1) : '—'),
    bestMode: 'max',
    hint: 'Wyraźne uderzenie stopy i werbla pomagające wokaliście utrzymać tempo na scenie',
  },
  {
    label: 'Indeks artefaktów HF (6–16 kHz)',
    unit: 'pkt',
    getValue: (t) => t.metrics.hfArtifactIndex,
    format: (v) => String(v ?? '—'),
    bestMode: 'min',
    hint: 'Niższy wynik = brak metalicznego syczenia na głośnych kolumnach wysokotonowych',
  },
  {
    label: 'Efektywne pasmo przenoszenia',
    unit: 'kHz',
    getValue: (t) => t.metrics.effectiveBandwidthHz,
    format: (v) => (typeof v === 'number' ? (v / 1000).toFixed(1) : '—'),
    bestMode: 'max',
    hint: 'Wykrywa obcięcie wysokich częstotliwości (np. 11 kHz lub 16 kHz)',
  },
  {
    label: 'Dynamika (Crest Factor / LRA)',
    unit: 'dB',
    getValue: (t) => t.metrics.crestFactorDb,
    format: (v) => (typeof v === 'number' ? v.toFixed(1) : '—'),
    bestMode: 'ideal_crest',
    hint: 'Optymalnie 9.5–15 dB: dynamiczny podkład bez efektu „ściany dźwięku”',
  },
  {
    label: 'Przesterowane próbki',
    unit: 'szt.',
    getValue: (t) => t.metrics.clippedSamples,
    format: (v) => String(v ?? '—'),
    bestMode: 'min',
    hint: '0 próbek gwarantuje czysty sygnał bez cyfrowego charczenia na dużym nagłośnieniu',
  },
];

function findBestTrackId(tracks: AnalyzedTrack[], row: MetricRow): string | null {
  if (tracks.length < 2 || row.bestMode === 'none') return null;
  const numericEntries = tracks
    .map((t) => ({ id: t.id, val: row.getValue(t) }))
    .filter((e): e is { id: string; val: number } => typeof e.val === 'number');
  if (numericEntries.length < 2) return null;

  const scoreFor = (val: number) => {
    if (row.bestMode === 'max') return val;
    if (row.bestMode === 'min') return -val;
    if (row.bestMode === 'ideal_crest') return -Math.abs(val - 12.0);
    if (row.bestMode === 'ideal_peak') {
      if (val > -0.3) return -100 - val;
      return -Math.abs(val - -1.2);
    }
    return -Math.abs(val - -14.0);
  };

  let best = numericEntries[0];
  let bestScore = scoreFor(best.val);
  for (let i = 1; i < numericEntries.length; i++) {
    const s = scoreFor(numericEntries[i].val);
    if (s > bestScore) {
      bestScore = s;
      best = numericEntries[i];
    }
  }
  return best.id;
}

export const ComparisonMatrix: React.FC<ComparisonMatrixProps> = ({ tracks, referenceTrack }) => {
  const visibleRows = ROWS.filter((r) => !r.requiresRef || Boolean(referenceTrack));

  return (
    <section className="space-y-6">
      <div className="border border-slate-800 bg-[#111622] rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-slate-100 tracking-tight">
              Macierz pomiarów scenicznych i studyjnych
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Parametry LUFS, True Peak dBTP, fazy basu PA, pogłosu oraz tłumienia wokalu względem oryginału.
            </p>
          </div>
          <span className="text-xs font-mono text-slate-400">
            Liczba wersji: {tracks.length}
            {referenceTrack ? ' + Oryginał' : ''}
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800 bg-[#0D121B]">
                <th className="py-3 px-5 text-xs font-medium text-slate-400 min-w-[270px]">
                  Parametr
                </th>
                {tracks.map((track) => (
                  <th
                    key={track.id}
                    className="py-3 px-4 text-xs font-semibold text-slate-200 min-w-[160px]"
                  >
                    <div className="flex items-center gap-2">
                      <span
                        className="w-2.5 h-2.5 rounded-xs shrink-0"
                        style={{ backgroundColor: track.color }}
                      />
                      <span className="truncate max-w-[180px]">{track.name}</span>
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {visibleRows.map((row) => {
                const bestId = findBestTrackId(tracks, row);
                return (
                  <tr key={row.label} className="hover:bg-slate-800/20 transition-colors">
                    <td className="py-2.5 px-5">
                      <div className="text-xs font-medium text-slate-200">{row.label}</div>
                      <div className="text-[11px] text-slate-500 mt-0.5">{row.hint}</div>
                    </td>
                    {tracks.map((track) => {
                      const val = row.getValue(track);
                      const isBest = bestId === track.id;
                      return (
                        <td
                          key={track.id}
                          className="py-2.5 px-4 font-mono tabular-nums text-sm whitespace-nowrap"
                        >
                          <span
                            className={`inline-flex items-center gap-1.5 ${
                              isBest ? 'text-cyan-300 font-semibold' : 'text-slate-300'
                            }`}
                          >
                            {row.format(val)}
                            {row.unit && (
                              <span className="text-[11px] text-slate-500 font-normal">
                                {row.unit}
                              </span>
                            )}
                            {isBest && (
                              <Check
                                className="w-3.5 h-3.5 text-cyan-400 shrink-0"
                                aria-label="Najlepszy wynik"
                              />
                            )}
                          </span>
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Per-track diagnostic cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {tracks.map((track) => (
          <div
            key={track.id}
            className="border border-slate-800 bg-[#111622] rounded-lg p-4 flex flex-col justify-between gap-3"
          >
            <div>
              <div className="flex items-center justify-between gap-2 mb-1">
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    className="w-2.5 h-2.5 rounded-xs shrink-0"
                    style={{ backgroundColor: track.color }}
                  />
                  <h3 className="text-sm font-semibold text-slate-100 truncate">{track.name}</h3>
                </div>
                <span className="font-mono tabular-nums text-sm font-semibold text-cyan-300 shrink-0">
                  {track.metrics.technicalScore}/100
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-400 mb-3 font-mono tabular-nums">
                <span>{track.metrics.integratedLufs.toFixed(1)} LUFS</span>
                <span aria-hidden="true">·</span>
                <span>{track.metrics.truePeakDb.toFixed(1)} dBTP</span>
                <span aria-hidden="true">·</span>
                <span>{track.metrics.bpm} BPM</span>
                <span aria-hidden="true">·</span>
                <span>{track.metrics.camelotKey}</span>
              </div>

              <div className="space-y-2 text-xs">
                {track.referenceComparison && (
                  <div className="flex items-start gap-2 text-cyan-300/90">
                    <Check className="w-3.5 h-3.5 mt-0.5 shrink-0 text-cyan-400" />
                    <span>
                      Vs Oryginał: tłumienie wokalu {track.referenceComparison.vocalAttenuationDb.toFixed(1)} dB,
                      zachowanie instrumentów {track.referenceComparison.instrumentalRetentionPct}%.
                    </span>
                  </div>
                )}
                {track.metrics.strengths.map((s, idx) => (
                  <div key={idx} className="flex items-start gap-2 text-emerald-300/90">
                    <Check className="w-3.5 h-3.5 mt-0.5 shrink-0 text-emerald-400" />
                    <span>{s}</span>
                  </div>
                ))}
                {track.metrics.warnings.map((w, idx) => (
                  <div key={idx} className="flex items-start gap-2 text-amber-300/90">
                    <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0 text-amber-400" />
                    <span>{w}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
};
