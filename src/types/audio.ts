export interface BandEnergy {
  id: 'sub' | 'bass' | 'lowMid' | 'presence' | 'brilliance' | 'air';
  label: string;
  rangeLabel: string;
  db: number;
  relativePct: number;
}

export interface RadarScores {
  vocalPocket: number;
  paMonoSafety: number;
  clarity: number;
  rhythmPunch: number;
  headroom: number;
  bandwidth: number;
}

export interface SpectrogramData {
  frames: number;
  bins: number;
  freqBinsHz: number[];
  dataDb: number[]; // length = frames * bins (row-major: frame * bins + bin)
}

export interface ReferenceComparison {
  offsetMs: number;
  bassGainMatchDb: number;
  vocalAttenuationDb: number;
  vocalBleedIndex: number; // 0-100 (lower = cleaner)
  instrumentalRetentionPct: number; // 0-100%
  deltaSpectrumDb: number[]; // 128 points: Instrumental - NormalizedOriginal
}

export interface TrackMetrics {
  sampleRate: number;
  channels: number;
  durationSec: number;
  bpm: number;
  musicalKey: string;
  camelotKey: string;
  keyConfidence: number;
  integratedLufs: number;
  shortTermMaxLufs: number;
  loudnessRangeLu: number;
  integratedRmsDb: number;
  samplePeakDb: number;
  truePeakDb: number;
  truePeakOvers: number;
  crestFactorDb: number;
  dynamicSpreadDb: number;
  noiseFloorDb: number;
  clippedSamples: number;
  effectiveBandwidthHz: number;
  spectralCentroidHz: number;
  hfArtifactIndex: number;
  vocalReverbTailIndex: number; // 0-100 (higher = smeared vocal reverb residue)
  stereoCorrelation: number;
  lowEndMonoCorrelation: number;
  midPhaseCorrelation: number;
  highPhaseCorrelation: number;
  phasePolarityInverted: boolean;
  stereoWidthPct: number;
  monoLossDb: number;
  centerVocalBandPct: number;
  transientPunchDb: number;
  bands: BandEnergy[];
  logSpectrumDb: number[]; // 128 points from 20Hz to 20kHz
  midLogSpectrumDb: number[]; // 128 points Mid-channel spectrum
  logSpectrumFreqs: number[];
  spectrogram: SpectrogramData;
  waveformPeaks: number[]; // 200 normalized peak values 0..1
  radar: RadarScores;
  baseTechnicalScore: number;
  technicalScore: number; // Updated when reference original is loaded
  warnings: string[];
  strengths: string[];
}

export interface AnalyzedTrack {
  id: string;
  name: string;
  fileSizeBytes: number;
  formatLabel: string;
  isDemo: boolean;
  color: string;
  buffer: AudioBuffer;
  objectUrl: string;
  metrics: TrackMetrics;
  excerptStartSec: number;
  excerptEndSec: number;
  referenceComparison?: ReferenceComparison;
}

export interface ReferenceTrack {
  id: string;
  name: string;
  fileSizeBytes: number;
  formatLabel: string;
  isDemo: boolean;
  buffer: AudioBuffer;
  objectUrl: string;
  metrics: TrackMetrics;
  excerptStartSec: number;
  excerptEndSec: number;
}

export interface LrcLine {
  timeSec: number;
  text: string;
}

export type StageExportProfile = 'pa_large' | 'karaoke' | 'raw';

export interface StageExportOptions {
  fixBassPhase?: boolean;
}

export interface MvsepRecommendation {
  sepType: number;
  modelName: string;
  addOpt1?: number;
  addOpt2?: number;
  addOpt3?: number;
  outputFormat: number;
  rationale: string;
}

export interface MvsepJobState {
  status: 'idle' | 'analyzing' | 'uploading' | 'waiting' | 'processing' | 'done' | 'error';
  hash?: string;
  recommendation?: MvsepRecommendation;
  downloadUrl?: string;
  fileName?: string;
  message?: string;
  error?: string;
  hasServerKey?: boolean;
}

export interface AiTrackEvaluation {
  trackId: string;
  trackName: string;
  vocalBleedScore: number;
  vocalBleedNotes: string;
  separationArtifactsScore: number;
  artifactsNotes: string;
  instrumentClarityScore: number;
  clarityNotes: string;
  overallPerceptualScore: number;
  bestUseCase: string;
  summaryVerdict: string;
  pros: string[];
  cons: string[];
}

export interface AiComparisonReport {
  winnerTrackId: string;
  winnerTrackName: string;
  ranking: string[];
  executiveSummary: string;
  detailedComparison: string;
  recommendation: string;
  tracks: AiTrackEvaluation[];
}
