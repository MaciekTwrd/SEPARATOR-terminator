import type {
  BandEnergy,
  RadarScores,
  ReferenceComparison,
  SpectrogramData,
  TrackMetrics,
} from '../types/audio';

const FFT_SIZE = 4096;
const SPEC_FFT_SIZE = 2048;
const NUM_LOG_BINS = 128;
const SPEC_FRAMES = 64;
const SPEC_BINS = 48;

export const LOG_FREQS: number[] = Array.from({ length: NUM_LOG_BINS }, (_, i) => {
  const minLog = Math.log10(20);
  const maxLog = Math.log10(20000);
  return Math.pow(10, minLog + (i / (NUM_LOG_BINS - 1)) * (maxLog - minLog));
});

const SPEC_FREQS: number[] = Array.from({ length: SPEC_BINS }, (_, i) => {
  const minLog = Math.log10(40);
  const maxLog = Math.log10(18000);
  return Math.pow(10, minLog + (i / (SPEC_BINS - 1)) * (maxLog - minLog));
});

const HANN_WINDOW = new Float32Array(FFT_SIZE);
for (let i = 0; i < FFT_SIZE; i++) {
  HANN_WINDOW[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1)));
}

const SPEC_HANN_WINDOW = new Float32Array(SPEC_FFT_SIZE);
for (let i = 0; i < SPEC_FFT_SIZE; i++) {
  SPEC_HANN_WINDOW[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (SPEC_FFT_SIZE - 1)));
}

// Krumhansl-Schmuckler Key Profiles (Major & Minor)
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const NOTE_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
const CAMELOT_MAJOR = ['8B', '3B', '10B', '5B', '12B', '7B', '2B', '9B', '4B', '11B', '6B', '1B'];
const CAMELOT_MINOR = ['5A', '12A', '7A', '2A', '9A', '4A', '11A', '6A', '1A', '8A', '3A', '10A'];

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function toDb(linear: number): number {
  return 20 * Math.log10(Math.max(linear, 1e-8));
}

function fftInPlace(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) {
      j ^= bit;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }

  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angle = (-2 * Math.PI) / len;
    const wStepRe = Math.cos(angle);
    const wStepIm = Math.sin(angle);

    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;

        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;

        const nextWRe = wRe * wStepRe - wIm * wStepIm;
        wIm = wRe * wStepIm + wIm * wStepRe;
        wRe = nextWRe;
      }
    }
  }
}

interface BiquadCoeffs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

/**
 * Computes ITU-R BS.1770-4 K-weighting biquad coefficients for arbitrary sampleRate.
 */
function buildKWeightingCoeffs(sampleRate: number): { shelf: BiquadCoeffs; hp: BiquadCoeffs } {
  // Stage 1: +4 dB high-shelf around 1681.97 Hz
  const f0Shelf = 1681.974450955533;
  const gDb = 3.999843853973347;
  const qShelf = 0.7071752369554196;
  const kShelf = Math.tan((Math.PI * f0Shelf) / sampleRate);
  const vh = Math.pow(10, gDb / 20);
  const vb = Math.pow(vh, 0.4996667741545416);
  const a0S = 1 + kShelf / qShelf + kShelf * kShelf;
  const shelf: BiquadCoeffs = {
    b0: (vh + (vb * kShelf) / qShelf + kShelf * kShelf) / a0S,
    b1: (2 * (kShelf * kShelf - vh)) / a0S,
    b2: (vh - (vb * kShelf) / qShelf + kShelf * kShelf) / a0S,
    a1: (2 * (kShelf * kShelf - 1)) / a0S,
    a2: (1 - kShelf / qShelf + kShelf * kShelf) / a0S,
  };

  // Stage 2: 2nd-order RLB high-pass around 38.135 Hz
  const f0Hp = 38.13547087602444;
  const qHp = 0.5003270373238773;
  const kHp = Math.tan((Math.PI * f0Hp) / sampleRate);
  const a0Hp = 1 + kHp / qHp + kHp * kHp;
  const hp: BiquadCoeffs = {
    b0: 1 / a0Hp,
    b1: -2 / a0Hp,
    b2: 1 / a0Hp,
    a1: (2 * (kHp * kHp - 1)) / a0Hp,
    a2: (1 - kHp / qHp + kHp * kHp) / a0Hp,
  };

  return { shelf, hp };
}

/**
 * Computes ITU-R BS.1770-4 Integrated LUFS, Short-Term Max LUFS (3s), and LRA (LU).
 */
function computeLoudnessMetrics(
  left: Float32Array,
  right: Float32Array,
  channels: number,
  sampleRate: number
): { integratedLufs: number; shortTermMaxLufs: number; loudnessRangeLu: number } {
  const length = left.length;
  if (length === 0 || sampleRate <= 0) {
    return { integratedLufs: -70, shortTermMaxLufs: -70, loudnessRangeLu: 0 };
  }

  const { shelf, hp } = buildKWeightingCoeffs(sampleRate);

  const stepSamples = Math.max(1, Math.floor(sampleRate * 0.1)); // 100ms hop
  const blockSteps = 4; // 400ms gated block
  const numSteps = Math.max(1, Math.floor(length / stepSamples));
  const stepMeanSq = new Float64Array(numSteps);

  let s1L_x1 = 0,
    s1L_x2 = 0,
    s1L_y1 = 0,
    s1L_y2 = 0;
  let s2L_x1 = 0,
    s2L_x2 = 0,
    s2L_y1 = 0,
    s2L_y2 = 0;

  let s1R_x1 = 0,
    s1R_x2 = 0,
    s1R_y1 = 0,
    s1R_y2 = 0;
  let s2R_x1 = 0,
    s2R_x2 = 0,
    s2R_y1 = 0,
    s2R_y2 = 0;

  for (let st = 0; st < numSteps; st++) {
    const start = st * stepSamples;
    const end = Math.min(length, start + stepSamples);
    let sumSq = 0;

    for (let i = start; i < end; i++) {
      const xl = left[i];
      const y1L =
        shelf.b0 * xl +
        shelf.b1 * s1L_x1 +
        shelf.b2 * s1L_x2 -
        shelf.a1 * s1L_y1 -
        shelf.a2 * s1L_y2;
      s1L_x2 = s1L_x1;
      s1L_x1 = xl;
      s1L_y2 = s1L_y1;
      s1L_y1 = y1L;

      const y2L =
        hp.b0 * y1L +
        hp.b1 * s2L_x1 +
        hp.b2 * s2L_x2 -
        hp.a1 * s2L_y1 -
        hp.a2 * s2L_y2;
      s2L_x2 = s2L_x1;
      s2L_x1 = y1L;
      s2L_y2 = s2L_y1;
      s2L_y1 = y2L;

      let energy = y2L * y2L;

      if (channels > 1) {
        const xr = right[i];
        const y1R =
          shelf.b0 * xr +
          shelf.b1 * s1R_x1 +
          shelf.b2 * s1R_x2 -
          shelf.a1 * s1R_y1 -
          shelf.a2 * s1R_y2;
        s1R_x2 = s1R_x1;
        s1R_x1 = xr;
        s1R_y2 = s1R_y1;
        s1R_y1 = y1R;

        const y2R =
          hp.b0 * y1R +
          hp.b1 * s2R_x1 +
          hp.b2 * s2R_x2 -
          hp.a1 * s2R_y1 -
          hp.a2 * s2R_y2;
        s2R_x2 = s2R_x1;
        s2R_x1 = y1R;
        s2R_y2 = s2R_y1;
        s2R_y1 = y2R;

        energy += y2R * y2R;
      } else {
        // Mono playback over stereo speakers contributes symmetrically in BS.1770
        energy *= 2;
      }

      sumSq += energy;
    }

    stepMeanSq[st] = sumSq / Math.max(1, end - start);
  }

  // 400ms blocks (sum of 4 consecutive 100ms steps)
  const blockPowers: number[] = [];
  if (numSteps < blockSteps) {
    let s = 0;
    for (let i = 0; i < numSteps; i++) s += stepMeanSq[i];
    blockPowers.push(s / numSteps);
  } else {
    for (let i = 0; i <= numSteps - blockSteps; i++) {
      const p =
        (stepMeanSq[i] + stepMeanSq[i + 1] + stepMeanSq[i + 2] + stepMeanSq[i + 3]) /
        blockSteps;
      blockPowers.push(p);
    }
  }

  const powerToLufs = (p: number) => -0.691 + 10 * Math.log10(Math.max(p, 1e-12));

  // Absolute gate: > -70 LUFS
  const absGated = blockPowers.filter((p) => powerToLufs(p) > -70);
  if (absGated.length === 0) {
    return { integratedLufs: -70, shortTermMaxLufs: -70, loudnessRangeLu: 0 };
  }
  const absMean = absGated.reduce((a, b) => a + b, 0) / absGated.length;
  const relThreshold = powerToLufs(absMean) - 10;

  const relGated = absGated.filter((p) => powerToLufs(p) >= relThreshold);
  const finalBlocks = relGated.length > 0 ? relGated : absGated;
  const finalMean = finalBlocks.reduce((a, b) => a + b, 0) / finalBlocks.length;
  const integratedLufs = clamp(Number(powerToLufs(finalMean).toFixed(1)), -70, 0);

  // 3-second Short-Term blocks (30 steps of 100ms) for Short-Term Max & LRA
  const stSteps = Math.min(30, numSteps);
  const stLufsList: number[] = [];
  let shortTermMaxLufs = integratedLufs;

  if (numSteps >= stSteps) {
    let run = 0;
    for (let i = 0; i < stSteps; i++) run += stepMeanSq[i];
    const p0 = run / stSteps;
    stLufsList.push(powerToLufs(p0));
    shortTermMaxLufs = stLufsList[0];

    for (let i = stSteps; i < numSteps; i++) {
      run += stepMeanSq[i] - stepMeanSq[i - stSteps];
      const lufs = powerToLufs(run / stSteps);
      stLufsList.push(lufs);
      if (lufs > shortTermMaxLufs) shortTermMaxLufs = lufs;
    }
  }

  const gatedSt = stLufsList.filter((l) => l > -70 && l >= integratedLufs - 20).sort((a, b) => a - b);
  let loudnessRangeLu = 0;
  if (gatedSt.length >= 4) {
    const p10 = gatedSt[Math.floor(gatedSt.length * 0.1)];
    const p95 = gatedSt[Math.floor(gatedSt.length * 0.95)];
    loudnessRangeLu = Number(Math.max(0, p95 - p10).toFixed(1));
  }

  return {
    integratedLufs,
    shortTermMaxLufs: clamp(Number(shortTermMaxLufs.toFixed(1)), -70, 0),
    loudnessRangeLu,
  };
}

/**
 * Computes 4x oversampled True Peak (dBTP) using Catmull-Rom cubic interpolation
 * around all candidate high-amplitude regions, detecting inter-sample overs (> 0 dBTP).
 */
function computeTruePeak(
  left: Float32Array,
  right: Float32Array,
  channels: number,
  samplePeakLinear: number
): { truePeakDb: number; truePeakOvers: number } {
  const threshold = Math.max(0.2, samplePeakLinear * 0.45);
  let truePeak = samplePeakLinear;
  let overs = 0;

  const evalChannel = (buf: Float32Array) => {
    const len = buf.length;
    for (let i = 1; i < len - 2; i++) {
      const p1 = buf[i];
      const p2 = buf[i + 1];
      if (Math.abs(p1) < threshold && Math.abs(p2) < threshold) continue;
      const p0 = buf[i - 1];
      const p3 = buf[i + 2];

      for (let sub = 1; sub <= 3; sub++) {
        const t = sub * 0.25;
        const t2 = t * t;
        const t3 = t2 * t;
        const interp =
          0.5 *
          (2 * p1 +
            (-p0 + p2) * t +
            (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
            (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
        const absVal = Math.abs(interp);
        if (absVal > truePeak) truePeak = absVal;
        if (absVal > 1.0) overs++;
      }
    }
  };

  evalChannel(left);
  if (channels > 1) evalChannel(right);

  return {
    truePeakDb: Number(clamp(toDb(truePeak), -96, 6).toFixed(1)),
    truePeakOvers: overs,
  };
}

/**
 * Estimates BPM starting from the track's energetic body (excerptStartSec) so silent/ambient intros
 * do not mislead tempo autocorrelation.
 */
function estimateBpm(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  startSec: number
): number {
  const hop = Math.max(1, Math.floor(sampleRate * 0.01)); // 10ms frames -> 100 Hz envelope
  const maxFrames = 4500; // up to 45s window
  const startSample = Math.max(0, Math.floor(Math.max(0, startSec - 4) * sampleRate));
  const availableFrames = Math.floor((left.length - startSample) / hop);
  const usedFrames = Math.min(maxFrames, availableFrames);

  // Fall back to beginning if remaining segment is too short
  const effectiveStart = usedFrames < 250 ? 0 : startSample;
  const frameCount = Math.min(maxFrames, Math.floor((left.length - effectiveStart) / hop));
  if (frameCount < 150) return 120;

  const env = new Float32Array(frameCount);
  for (let f = 0; f < frameCount; f++) {
    const start = effectiveStart + f * hop;
    let sum = 0;
    const end = Math.min(left.length, start + hop);
    for (let i = start; i < end; i++) {
      const m = 0.5 * (left[i] + right[i]);
      sum += m * m;
    }
    env[f] = Math.sqrt(sum / Math.max(1, end - start));
  }

  const onset = new Float32Array(frameCount);
  for (let f = 1; f < frameCount; f++) {
    onset[f] = Math.max(0, env[f] - env[f - 1]);
  }

  const minLag = Math.floor((60 / 180) * 100);
  const maxLag = Math.ceil((60 / 65) * 100);
  let bestLag = 50;
  let bestScore = -1;

  for (let lag = minLag; lag <= maxLag; lag++) {
    let corr = 0;
    const n = frameCount - lag;
    for (let i = 0; i < n; i++) {
      corr += onset[i] * onset[i + lag];
    }
    const bpm = (60 * 100) / lag;
    const tempoPrior = 1 - Math.abs(bpm - 118) * 0.0018;
    const weighted = (corr / Math.max(1, n)) * tempoPrior;
    if (weighted > bestScore) {
      bestScore = weighted;
      bestLag = lag;
    }
  }

  return Math.round(clamp((60 * 100) / bestLag, 65, 180));
}

function estimateMusicalKey(
  avgPowerSpectrum: Float64Array,
  binHz: number
): { musicalKey: string; camelotKey: string; keyConfidence: number } {
  const chroma = new Float64Array(12);
  const startBin = Math.max(1, Math.floor(65 / binHz));
  const endBin = Math.min(avgPowerSpectrum.length - 1, Math.ceil(2000 / binHz));

  for (let b = startBin; b <= endBin; b++) {
    const freq = b * binHz;
    const midi = 69 + 12 * Math.log2(freq / 440);
    const pitchClass = ((Math.round(midi) % 12) + 12) % 12;
    chroma[pitchClass] += Math.sqrt(avgPowerSpectrum[b]);
  }

  const chromaMean = chroma.reduce((a, b) => a + b, 0) / 12;
  let chromaVar = 0;
  for (let i = 0; i < 12; i++) {
    chromaVar += (chroma[i] - chromaMean) * (chroma[i] - chromaMean);
  }
  if (chromaVar < 1e-9) {
    return { musicalKey: 'C-dur', camelotKey: '8B', keyConfidence: 0 };
  }

  const correlateProfile = (profile: number[], shift: number): number => {
    const profMean = profile.reduce((a, b) => a + b, 0) / 12;
    let num = 0;
    let profVar = 0;
    for (let i = 0; i < 12; i++) {
      const cVal = chroma[(i + shift) % 12] - chromaMean;
      const pVal = profile[i] - profMean;
      num += cVal * pVal;
      profVar += pVal * pVal;
    }
    return num / Math.sqrt(chromaVar * profVar);
  };

  let bestCorr = -1;
  let bestRoot = 0;
  let bestMode: 'major' | 'minor' = 'major';

  for (let root = 0; root < 12; root++) {
    const maj = correlateProfile(MAJOR_PROFILE, root);
    if (maj > bestCorr) {
      bestCorr = maj;
      bestRoot = root;
      bestMode = 'major';
    }

    const min = correlateProfile(MINOR_PROFILE, root);
    if (min > bestCorr) {
      bestCorr = min;
      bestRoot = root;
      bestMode = 'minor';
    }
  }

  const musicalKey =
    bestMode === 'major' ? `${NOTE_NAMES[bestRoot]}-dur` : `${NOTE_NAMES[bestRoot]}-moll`;
  const camelotKey = bestMode === 'major' ? CAMELOT_MAJOR[bestRoot] : CAMELOT_MINOR[bestRoot];
  const keyConfidence = clamp(Math.round(bestCorr * 100), 10, 99);

  return { musicalKey, camelotKey, keyConfidence };
}

/**
 * Generates a compact 64x48 time-frequency log spectrogram for visual artifact & vocal-residue inspection.
 */
function computeSpectrogram(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number
): SpectrogramData {
  const length = left.length;
  const halfBins = SPEC_FFT_SIZE / 2;
  const binHz = sampleRate / SPEC_FFT_SIZE;
  const re = new Float64Array(SPEC_FFT_SIZE);
  const im = new Float64Array(SPEC_FFT_SIZE);
  const dataDb = new Array<number>(SPEC_FRAMES * SPEC_BINS).fill(-90);
  const nyquist = sampleRate / 2;

  for (let f = 0; f < SPEC_FRAMES; f++) {
    const start =
      length <= SPEC_FFT_SIZE
        ? 0
        : Math.floor((f / Math.max(1, SPEC_FRAMES - 1)) * (length - SPEC_FFT_SIZE));

    for (let i = 0; i < SPEC_FFT_SIZE; i++) {
      const idx = start + i;
      const mono = idx < length ? 0.5 * (left[idx] + right[idx]) : 0;
      re[i] = mono * SPEC_HANN_WINDOW[i];
      im[i] = 0;
    }
    fftInPlace(re, im);

    const norm = SPEC_FFT_SIZE * 0.25;
    for (let bIdx = 0; bIdx < SPEC_BINS; bIdx++) {
      const freq = SPEC_FREQS[bIdx];
      if (freq >= nyquist) {
        dataDb[f * SPEC_BINS + bIdx] = -90;
        continue;
      }
      const exactBin = freq / binHz;
      const radius = Math.max(0, Math.floor(exactBin * 0.06));
      const from = Math.max(1, Math.floor(exactBin) - radius);
      const to = Math.min(halfBins - 1, Math.ceil(exactBin) + radius);

      let sumP = 0;
      for (let b = from; b <= to; b++) {
        const rr = re[b] / norm;
        const ii = im[b] / norm;
        sumP += rr * rr + ii * ii;
      }
      const meanP = sumP / Math.max(1, to - from + 1);
      dataDb[f * SPEC_BINS + bIdx] = Number(clamp(toDb(Math.sqrt(meanP)), -90, 0).toFixed(1));
    }
  }

  return {
    frames: SPEC_FRAMES,
    bins: SPEC_BINS,
    freqBinsHz: SPEC_FREQS,
    dataDb,
  };
}

export function analyzeAudioBuffer(buffer: AudioBuffer): {
  metrics: TrackMetrics;
  excerptStartSec: number;
  excerptEndSec: number;
} {
  const sampleRate = buffer.sampleRate;
  const channels = buffer.numberOfChannels;
  const length = buffer.length;
  const durationSec = buffer.duration;

  const left = buffer.getChannelData(0);
  const right = channels > 1 ? buffer.getChannelData(1) : left;

  // 1. Sample Peak, True Peak (4x), Clipping, Stereo Correlation, Mid/Side Energy
  let peakAbs = 0;
  let clippedSamples = 0;
  let sumL2 = 0;
  let sumR2 = 0;
  let sumLR = 0;
  let sumMid2 = 0;
  let sumSide2 = 0;

  for (let i = 0; i < length; i++) {
    const l = left[i];
    const r = right[i];
    const absL = Math.abs(l);
    const absR = Math.abs(r);
    if (absL > peakAbs) peakAbs = absL;
    if (absR > peakAbs) peakAbs = absR;
    if (absL >= 0.999 || absR >= 0.999) {
      clippedSamples++;
    }
    sumL2 += l * l;
    sumR2 += r * r;
    sumLR += l * r;
    const mid = 0.5 * (l + r);
    const side = 0.5 * (l - r);
    sumMid2 += mid * mid;
    sumSide2 += side * side;
  }

  const samplePeakDb = toDb(peakAbs);
  const { truePeakDb, truePeakOvers } = computeTruePeak(left, right, channels, peakAbs);

  const stereoCorrelation =
    channels > 1 && sumL2 > 0 && sumR2 > 0
      ? clamp(sumLR / Math.sqrt(sumL2 * sumR2), -1, 1)
      : 1;
  const totalMsEnergy = sumMid2 + sumSide2;
  const stereoWidthPct =
    channels > 1 && totalMsEnergy > 0 ? clamp((sumSide2 / totalMsEnergy) * 100, 0, 100) : 0;

  const totalStereoRms = Math.sqrt((sumL2 + sumR2) / (2 * Math.max(length, 1)));
  const monoSumRms = Math.sqrt(sumMid2 / Math.max(length, 1));
  const monoLossDb = Math.max(0, toDb(totalStereoRms) - toDb(monoSumRms));

  // ITU-R BS.1770 K-Weighted LUFS
  const { integratedLufs, shortTermMaxLufs, loudnessRangeLu } = computeLoudnessMetrics(
    left,
    right,
    channels,
    sampleRate
  );

  // 2. 400ms Window Stereo RMS distribution
  const windowSamples = Math.max(1, Math.floor(sampleRate * 0.4));
  const windowRmsDbs: number[] = [];
  const windowLinearEnergy: number[] = [];

  for (let start = 0; start + windowSamples <= length; start += windowSamples) {
    let e = 0;
    for (let i = start; i < start + windowSamples; i++) {
      const l = left[i];
      const r = right[i];
      e += 0.5 * (l * l + r * r);
    }
    const meanE = e / windowSamples;
    windowLinearEnergy.push(meanE);
    windowRmsDbs.push(toDb(Math.sqrt(meanE)));
  }

  if (windowRmsDbs.length === 0) {
    windowRmsDbs.push(toDb(totalStereoRms));
    windowLinearEnergy.push(totalStereoRms * totalStereoRms);
  }

  const activeEnergies = windowLinearEnergy.filter((e) => toDb(Math.sqrt(e)) > -55);
  const usedEnergies = activeEnergies.length > 0 ? activeEnergies : windowLinearEnergy;
  const meanActiveEnergy =
    usedEnergies.reduce((acc, v) => acc + v, 0) / Math.max(usedEnergies.length, 1);
  const integratedRmsDb = toDb(Math.sqrt(meanActiveEnergy));
  const crestFactorDb = Math.max(0, samplePeakDb - integratedRmsDb);

  const sortedDbs = [...windowRmsDbs].sort((a, b) => a - b);
  const p05 = sortedDbs[Math.floor(sortedDbs.length * 0.05)] ?? integratedRmsDb - 20;
  const p20 = sortedDbs[Math.floor(sortedDbs.length * 0.2)] ?? integratedRmsDb - 10;
  const p95 = sortedDbs[Math.floor(sortedDbs.length * 0.95)] ?? integratedRmsDb;
  const noiseFloorDb = p05;
  const dynamicSpreadDb = Math.max(0, p95 - p20);

  // Rhythmic transient punch (25ms vs 400ms)
  const shortWin = Math.max(1, Math.floor(sampleRate * 0.025));
  const punchRatios: number[] = [];
  const stride = Math.max(shortWin, Math.floor(length / 400));
  for (let start = 0; start + windowSamples <= length; start += stride) {
    let longE = 0;
    for (let i = start; i < start + windowSamples; i++) {
      longE += 0.5 * (left[i] * left[i] + right[i] * right[i]);
    }
    const longRms = Math.sqrt(longE / windowSamples);
    if (toDb(longRms) <= -50) continue;

    let maxShortRms = 0;
    for (let s = start; s + shortWin <= start + windowSamples; s += shortWin) {
      let se = 0;
      for (let i = s; i < s + shortWin; i++) {
        se += 0.5 * (left[i] * left[i] + right[i] * right[i]);
      }
      const sRms = Math.sqrt(se / shortWin);
      if (sRms > maxShortRms) maxShortRms = sRms;
    }
    punchRatios.push(Math.max(0, toDb(maxShortRms) - toDb(longRms)));
  }
  const transientPunchDb =
    punchRatios.length > 0
      ? punchRatios.reduce((a, b) => a + b, 0) / punchRatios.length
      : Math.min(8, crestFactorDb * 0.5);

  // Best 16s excerpt window
  const excerptSec = Math.min(16, durationSec);
  const windowsInExcerpt = Math.max(1, Math.round(excerptSec / 0.4));
  let bestStartIdx = 0;
  let bestSum = -1;
  if (windowLinearEnergy.length > windowsInExcerpt) {
    let running = 0;
    for (let i = 0; i < windowsInExcerpt; i++) running += windowLinearEnergy[i];
    bestSum = running;
    for (let i = windowsInExcerpt; i < windowLinearEnergy.length; i++) {
      running += windowLinearEnergy[i] - windowLinearEnergy[i - windowsInExcerpt];
      if (running > bestSum) {
        bestSum = running;
        bestStartIdx = i - windowsInExcerpt + 1;
      }
    }
  }
  const excerptStartSec = Number((bestStartIdx * 0.4).toFixed(1));
  const excerptEndSec = Number(Math.min(durationSec, excerptStartSec + excerptSec).toFixed(1));

  // 3. Waveform Peaks (200 buckets)
  const numWaveformPoints = 200;
  const bucketSize = Math.max(1, Math.floor(length / numWaveformPoints));
  const waveformPeaks: number[] = [];
  for (let b = 0; b < numWaveformPoints; b++) {
    const start = b * bucketSize;
    const end = Math.min(length, start + bucketSize);
    let maxVal = 0;
    const step = Math.max(1, Math.floor((end - start) / 128));
    for (let i = start; i < end; i += step) {
      const v = Math.max(Math.abs(left[i]), Math.abs(right[i]));
      if (v > maxVal) maxVal = v;
    }
    waveformPeaks.push(clamp(maxVal, 0, 1));
  }

  // 4. Multi-frame Stereo + Mid FFT Spectral & Phase Analysis
  const halfBins = FFT_SIZE / 2;
  const avgPowerSpectrum = new Float64Array(halfBins);
  const avgMidPowerSpectrum = new Float64Array(halfBins);
  const reL = new Float64Array(FFT_SIZE);
  const imL = new Float64Array(FFT_SIZE);
  const reR = new Float64Array(FFT_SIZE);
  const imR = new Float64Array(FFT_SIZE);

  const candidateStarts: number[] = [];
  if (length < FFT_SIZE) {
    candidateStarts.push(0);
  } else {
    const totalPossibleFrames = Math.max(1, Math.floor((length - FFT_SIZE) / FFT_SIZE));
    const targetFrames = Math.min(48, totalPossibleFrames);
    for (let f = 0; f < targetFrames; f++) {
      const start = Math.floor((f / Math.max(targetFrames, 1)) * Math.max(0, length - FFT_SIZE));
      let frameE = 0;
      for (let k = 0; k < FFT_SIZE; k += 16) {
        const l = left[start + k];
        const r = right[start + k];
        frameE += 0.5 * (l * l + r * r);
      }
      if (toDb(Math.sqrt(frameE / (FFT_SIZE / 16))) > -58) {
        candidateStarts.push(start);
      }
    }
    if (candidateStarts.length === 0) {
      candidateStarts.push(Math.floor((length - FFT_SIZE) / 2));
    }
  }

  const frameHfFluxValues: number[] = [];
  const frameMidEnergies: number[] = [];
  let prevHfBins: Float64Array | null = null;
  const binHz = sampleRate / FFT_SIZE;
  const hfStartBin = Math.floor(6000 / binHz);
  const hfEndBin = Math.min(halfBins - 1, Math.floor(16000 / binHz));
  const lowEndStartBin = Math.max(1, Math.floor(20 / binHz));
  const lowEndEndBin = Math.min(halfBins - 1, Math.ceil(200 / binHz));
  const midStartBin = Math.max(1, Math.floor(300 / binHz));
  const midEndBin = Math.min(halfBins - 1, Math.ceil(4000 / binHz));
  const highStartBin = Math.max(1, Math.floor(4000 / binHz));
  const highEndBin = Math.min(halfBins - 1, Math.ceil(16000 / binHz));

  let lowCrossRealSum = 0;
  let lowLeftPowerSum = 0;
  let lowRightPowerSum = 0;
  let midCrossRealSum = 0;
  let midLeftPowerSum = 0;
  let midRightPowerSum = 0;
  let highCrossRealSum = 0;
  let highLeftPowerSum = 0;
  let highRightPowerSum = 0;

  for (const start of candidateStarts) {
    for (let i = 0; i < FFT_SIZE; i++) {
      const idx = start + i;
      const l = idx < length ? left[idx] : 0;
      const r = idx < length ? right[idx] : 0;
      reL[i] = l * HANN_WINDOW[i];
      imL[i] = 0;
      reR[i] = r * HANN_WINDOW[i];
      imR[i] = 0;
    }
    fftInPlace(reL, imL);
    if (channels > 1) {
      fftInPlace(reR, imR);
    } else {
      reR.set(reL);
      imR.set(imL);
    }

    const currHfBins = new Float64Array(Math.max(1, hfEndBin - hfStartBin + 1));
    const normFactor = FFT_SIZE * 0.25;
    let frameMidSum = 0;

    for (let b = 0; b < halfBins; b++) {
      const lr = reL[b] / normFactor;
      const li = imL[b] / normFactor;
      const rr = reR[b] / normFactor;
      const ri = imR[b] / normFactor;

      const pL = lr * lr + li * li;
      const pR = rr * rr + ri * ri;
      const pStereo = 0.5 * (pL + pR);
      const midRe = 0.5 * (lr + rr);
      const midIm = 0.5 * (li + ri);
      const pMid = midRe * midRe + midIm * midIm;

      avgPowerSpectrum[b] += pStereo;
      avgMidPowerSpectrum[b] += pMid;

      if (b >= hfStartBin && b <= hfEndBin) {
        currHfBins[b - hfStartBin] = Math.sqrt(pStereo);
      }
      if (b >= lowEndStartBin && b <= lowEndEndBin) {
        lowCrossRealSum += lr * rr + li * ri;
        lowLeftPowerSum += pL;
        lowRightPowerSum += pR;
      }
      if (b >= midStartBin && b <= midEndBin) {
        midCrossRealSum += lr * rr + li * ri;
        midLeftPowerSum += pL;
        midRightPowerSum += pR;
        frameMidSum += pMid;
      }
      if (b >= highStartBin && b <= highEndBin) {
        highCrossRealSum += lr * rr + li * ri;
        highLeftPowerSum += pL;
        highRightPowerSum += pR;
      }
    }

    frameMidEnergies.push(toDb(Math.sqrt(frameMidSum)));

    if (prevHfBins) {
      let diffSum = 0;
      let energySum = 1e-9;
      for (let i = 0; i < currHfBins.length; i++) {
        diffSum += Math.abs(currHfBins[i] - prevHfBins[i]);
        energySum += currHfBins[i] + prevHfBins[i];
      }
      frameHfFluxValues.push(diffSum / energySum);
    }
    prevHfBins = currHfBins;
  }

  const numFrames = Math.max(1, candidateStarts.length);
  for (let b = 0; b < halfBins; b++) {
    avgPowerSpectrum[b] /= numFrames;
    avgMidPowerSpectrum[b] /= numFrames;
  }

  const lowEndMonoCorrelation =
    channels > 1 && lowLeftPowerSum > 0 && lowRightPowerSum > 0
      ? clamp(lowCrossRealSum / Math.sqrt(lowLeftPowerSum * lowRightPowerSum), -1, 1)
      : 1;
  const midPhaseCorrelation =
    channels > 1 && midLeftPowerSum > 0 && midRightPowerSum > 0
      ? clamp(midCrossRealSum / Math.sqrt(midLeftPowerSum * midRightPowerSum), -1, 1)
      : 1;
  const highPhaseCorrelation =
    channels > 1 && highLeftPowerSum > 0 && highRightPowerSum > 0
      ? clamp(highCrossRealSum / Math.sqrt(highLeftPowerSum * highRightPowerSum), -1, 1)
      : 1;

  const phasePolarityInverted = channels > 1 && lowEndMonoCorrelation < -0.25;

  // Vocal reverb/echo residue index (flatness/persistence of mid-band sustain vs punch)
  let vocalReverbTailIndex = 18;
  if (frameMidEnergies.length >= 6) {
    const sortedMid = [...frameMidEnergies].sort((a, b) => a - b);
    const lowMidFloor = sortedMid[Math.floor(sortedMid.length * 0.25)];
    const highMidPeak = sortedMid[Math.floor(sortedMid.length * 0.9)];
    const midContrast = Math.max(0, highMidPeak - lowMidFloor);
    // Low contrast + high mid energy + low transient punch indicates smeared vocal reverb residue
    vocalReverbTailIndex = clamp(
      Math.round(58 - midContrast * 3.8 + Math.max(0, 4.0 - transientPunchDb) * 6.5),
      5,
      98
    );
  }

  // BPM (from active body) & Musical Key detection
  const bpm = estimateBpm(left, right, sampleRate, excerptStartSec);
  const { musicalKey, camelotKey, keyConfidence } = estimateMusicalKey(avgPowerSpectrum, binHz);

  // Spectrogram 2D
  const spectrogram = computeSpectrogram(left, right, sampleRate);

  // Center-channel vocal band dominance (800 Hz - 3500 Hz)
  const vocStartBin = Math.max(1, Math.floor(800 / binHz));
  const vocEndBin = Math.min(halfBins - 1, Math.ceil(3500 / binHz));
  let midVocalPower = 0;
  let midTotalPower = 1e-12;
  for (let b = 1; b < halfBins; b++) {
    const pMid = avgMidPowerSpectrum[b];
    midTotalPower += pMid;
    if (b >= vocStartBin && b <= vocEndBin) {
      midVocalPower += pMid;
    }
  }
  const centerVocalBandPct = Number(((midVocalPower / midTotalPower) * 100).toFixed(1));

  // HF Artifact / Shimmer Index
  const meanHfFlux =
    frameHfFluxValues.length > 0
      ? frameHfFluxValues.reduce((a, b) => a + b, 0) / frameHfFluxValues.length
      : 0.25;
  let jaggedSum = 0;
  let jaggedCount = 0;
  for (let b = Math.max(1, hfStartBin); b < hfEndBin - 1; b++) {
    const dbPrev = toDb(Math.sqrt(avgPowerSpectrum[b - 1]));
    const dbCurr = toDb(Math.sqrt(avgPowerSpectrum[b]));
    const dbNext = toDb(Math.sqrt(avgPowerSpectrum[b + 1]));
    jaggedSum += Math.abs(dbCurr - 0.5 * (dbPrev + dbNext));
    jaggedCount++;
  }
  const avgJaggedDb = jaggedCount > 0 ? jaggedSum / jaggedCount : 0;
  const hfArtifactIndex = clamp(Math.round(meanHfFlux * 45 + avgJaggedDb * 12), 0, 100);

  const sampleLogCurve = (powerArray: Float64Array): number[] =>
    LOG_FREQS.map((freq) => {
      const nyquist = sampleRate / 2;
      if (freq >= nyquist) return -110;
      const exactBin = freq / binHz;
      const lowBin = Math.max(1, Math.floor(exactBin));
      const highBin = Math.min(halfBins - 1, Math.ceil(exactBin));
      const radius = Math.max(0, Math.floor(exactBin * 0.04));
      const from = Math.max(1, lowBin - radius);
      const to = Math.min(halfBins - 1, highBin + radius);
      let sumP = 0;
      for (let b = from; b <= to; b++) sumP += powerArray[b];
      const meanP = sumP / Math.max(1, to - from + 1);
      return Number(clamp(toDb(Math.sqrt(meanP)), -105, 0).toFixed(1));
    });

  const logSpectrumDb = sampleLogCurve(avgPowerSpectrum);
  const midLogSpectrumDb = sampleLogCurve(avgMidPowerSpectrum);

  // Spectral Centroid & Effective Bandwidth
  let weightedFreqSum = 0;
  let totalMagSum = 0;
  for (let b = 1; b < halfBins; b++) {
    const f = b * binHz;
    const mag = Math.sqrt(avgPowerSpectrum[b]);
    if (f >= 20 && f <= 20000) {
      weightedFreqSum += f * mag;
      totalMagSum += mag;
    }
  }
  const spectralCentroidHz = Math.round(totalMagSum > 0 ? weightedFreqSum / totalMagSum : 1000);

  let peakLogMidDb = -105;
  for (let i = 0; i < LOG_FREQS.length; i++) {
    if (LOG_FREQS[i] >= 80 && LOG_FREQS[i] <= 4000 && logSpectrumDb[i] > peakLogMidDb) {
      peakLogMidDb = logSpectrumDb[i];
    }
  }
  const thresholdDb = peakLogMidDb - 54;
  let effectiveBandwidthHz = 2000;
  for (let i = LOG_FREQS.length - 1; i >= 0; i--) {
    if (logSpectrumDb[i] > thresholdDb && LOG_FREQS[i] < sampleRate / 2) {
      effectiveBandwidthHz = Math.round(LOG_FREQS[i]);
      break;
    }
  }

  // 6-Band Energy Distribution
  const bandDefs: Array<{
    id: BandEnergy['id'];
    label: string;
    rangeLabel: string;
    minHz: number;
    maxHz: number;
  }> = [
    { id: 'sub', label: 'Sub-bas', rangeLabel: '20–60 Hz', minHz: 20, maxHz: 60 },
    { id: 'bass', label: 'Bas', rangeLabel: '60–250 Hz', minHz: 60, maxHz: 250 },
    { id: 'lowMid', label: 'Niski środek', rangeLabel: '250–800 Hz', minHz: 250, maxHz: 800 },
    { id: 'presence', label: 'Prezencja', rangeLabel: '0.8–4 kHz', minHz: 800, maxHz: 4000 },
    { id: 'brilliance', label: 'Blask', rangeLabel: '4–12 kHz', minHz: 4000, maxHz: 12000 },
    { id: 'air', label: 'Powietrze', rangeLabel: '12–20 kHz', minHz: 12000, maxHz: 20000 },
  ];

  const bandPowers = bandDefs.map((band) => {
    const bStart = Math.max(1, Math.floor(band.minHz / binHz));
    const bEnd = Math.min(halfBins - 1, Math.ceil(band.maxHz / binHz));
    let powerSum = 0;
    for (let b = bStart; b <= bEnd; b++) {
      powerSum += avgPowerSpectrum[b];
    }
    return powerSum;
  });

  const totalBandPower = Math.max(1e-12, bandPowers.reduce((a, b) => a + b, 0));
  const bands: BandEnergy[] = bandDefs.map((def, idx) => {
    const p = bandPowers[idx];
    return {
      id: def.id,
      label: def.label,
      rangeLabel: def.rangeLabel,
      db: Number(clamp(toDb(Math.sqrt(p)), -96, 0).toFixed(1)),
      relativePct: Number(((p / totalBandPower) * 100).toFixed(1)),
    };
  });

  // LIVE PERFORMANCE & KARAOKE SUITABILITY SCORING
  const presencePct = bands[3].relativePct;
  let vocalPocketPenalty = 0;
  if (centerVocalBandPct > 28) vocalPocketPenalty += (centerVocalBandPct - 28) * 1.9;
  if (presencePct > 32) vocalPocketPenalty += (presencePct - 32) * 1.3;
  if (noiseFloorDb > -48) vocalPocketPenalty += (noiseFloorDb - -48) * 1.1;
  if (vocalReverbTailIndex > 55) vocalPocketPenalty += (vocalReverbTailIndex - 55) * 0.25;
  const vocalPocketScore = clamp(Math.round(96 - vocalPocketPenalty), 15, 100);

  let paMonoSafetyScore = 96;
  if (channels === 1) {
    paMonoSafetyScore = 76;
  } else {
    const lowEndPenalty =
      lowEndMonoCorrelation < 0.7 ? (0.7 - lowEndMonoCorrelation) * 55 : 0;
    const monoLossPenalty = monoLossDb > 1.0 ? (monoLossDb - 1.0) * 12 : 0;
    const corrPenalty =
      stereoCorrelation < 0.15 ? (0.15 - stereoCorrelation) * 70 : 0;
    paMonoSafetyScore = clamp(
      Math.round(98 - lowEndPenalty - monoLossPenalty - corrPenalty),
      10,
      100
    );
  }

  const airPct = bands[5].relativePct;
  const brilliancePct = bands[4].relativePct;
  const hfPresenceBonus = airPct > 0.05 ? 8 : brilliancePct > 1.5 ? 4 : 0;
  const clarityScore = clamp(
    Math.round(98 - hfArtifactIndex * 0.82 + hfPresenceBonus - 4),
    15,
    100
  );

  const bassFoundationPct = bands[1].relativePct + bands[0].relativePct;
  const crestScore =
    crestFactorDb >= 9.5 && crestFactorDb <= 16.5
      ? 96
      : crestFactorDb < 9.5
        ? clamp(Math.round((crestFactorDb / 9.5) * 90), 20, 95)
        : clamp(Math.round(96 - (crestFactorDb - 16.5) * 2), 68, 96);
  const punchScore = clamp(Math.round((transientPunchDb / 6.5) * 95), 25, 100);
  const bassCuePenalty = bassFoundationPct < 14 ? (14 - bassFoundationPct) * 2.2 : 0;
  const rhythmPunchScore = clamp(
    Math.round(crestScore * 0.45 + punchScore * 0.55 - bassCuePenalty),
    15,
    100
  );

  const clipPenalty = Math.min(
    55,
    clippedSamples > 0 ? 15 + Math.log10(clippedSamples + 1) * 11 : 0
  );
  const truePeakPenalty = truePeakDb > 0 ? Math.min(20, 8 + truePeakDb * 6) : truePeakDb > -0.3 ? 6 : 0;
  const headroomScore = clamp(Math.round(100 - clipPenalty - truePeakPenalty), 10, 100);

  const bandwidthScore = clamp(
    Math.round(((effectiveBandwidthHz - 8000) / (18500 - 8000)) * 75 + 25),
    15,
    100
  );

  const radar: RadarScores = {
    vocalPocket: vocalPocketScore,
    paMonoSafety: paMonoSafetyScore,
    clarity: clarityScore,
    rhythmPunch: rhythmPunchScore,
    headroom: headroomScore,
    bandwidth: bandwidthScore,
  };

  const baseTechnicalScore = Math.round(
    vocalPocketScore * 0.25 +
      paMonoSafetyScore * 0.2 +
      clarityScore * 0.2 +
      rhythmPunchScore * 0.15 +
      headroomScore * 0.12 +
      bandwidthScore * 0.08
  );

  const warnings: string[] = [];
  const strengths: string[] = [];

  if (centerVocalBandPct > 32) {
    warnings.push(
      `Wysokie zagęszczenie środka w kanale centralnym (${centerVocalBandPct}% w 0.8–3.5 kHz) — ryzyko kolizji z mikrofonem na żywo.`
    );
  } else {
    strengths.push(
      `Czysta przestrzeń pod głos w kanale centralnym (${centerVocalBandPct}% w paśmie wokalu).`
    );
  }

  if (vocalReverbTailIndex > 60) {
    warnings.push(
      `Wykryto rozmyty ogon pogłosowy w paśmie głosu (${vocalReverbTailIndex}/100) — może brzmieć jak echo po wokalu.`
    );
  }

  if (phasePolarityInverted) {
    warnings.push(
      `Odwrócona faza basu L/R (r=${lowEndMonoCorrelation.toFixed(2)}) — na subwooferach PA bas zaniknie bez korekcji fazy.`
    );
  } else if (channels > 1 && (lowEndMonoCorrelation < 0.65 || monoLossDb > 2.5)) {
    warnings.push(
      `Ryzyko zaniku basu/fazy na nagłośnieniu mono PA (korelacja ${lowEndMonoCorrelation.toFixed(2)}, strata ${monoLossDb.toFixed(1)} dB).`
    );
  } else if (channels > 1) {
    strengths.push(
      `Bezpieczna faza na nagłośnieniu mono PA (korelacja basu ${lowEndMonoCorrelation.toFixed(2)}, strata ${monoLossDb.toFixed(1)} dB).`
    );
  }

  if (clippedSamples > 10 || truePeakOvers > 0) {
    warnings.push(
      `Przekroczenie True Peak (${truePeakDb.toFixed(1)} dBTP, ${clippedSamples} przesterów) — ryzyko zniekształceń na głośnym PA.`
    );
  } else if (truePeakDb <= -0.5) {
    strengths.push(`Bezpieczny headroom sceniczny (${truePeakDb.toFixed(1)} dBTP, ${integratedLufs.toFixed(1)} LUFS).`);
  }

  if (hfArtifactIndex >= 40) {
    warnings.push(
      'Wyraźne falowanie góry pasma — na wysokotonowych kolumnach estradowych może brzmieć metalicznie.'
    );
  } else if (hfArtifactIndex <= 26) {
    strengths.push('Czysta, niemęcząca góra pasma bezpieczna dla głośnych odsłuchów.');
  }

  if (transientPunchDb < 3.2 || crestFactorDb < 7.5) {
    warnings.push(
      `Słabszy impuls rytmiczny (${transientPunchDb.toFixed(1)} dB) — wokalista może mieć trudniej z utrzymaniem timingu.`
    );
  } else if (transientPunchDb >= 4.2) {
    strengths.push(
      `Wyraźny impuls rytmiczny (${transientPunchDb.toFixed(1)} dB) ułatwiający śpiewanie w tempie.`
    );
  }

  if (effectiveBandwidthHz < 13500) {
    warnings.push(
      `Mocne obcięcie góry powyżej ${(effectiveBandwidthHz / 1000).toFixed(1)} kHz — podkład brzmi matowo.`
    );
  }

  return {
    metrics: {
      sampleRate,
      channels,
      durationSec,
      bpm,
      musicalKey,
      camelotKey,
      keyConfidence,
      integratedLufs,
      shortTermMaxLufs,
      loudnessRangeLu,
      integratedRmsDb: Number(integratedRmsDb.toFixed(1)),
      samplePeakDb: Number(samplePeakDb.toFixed(1)),
      truePeakDb,
      truePeakOvers,
      crestFactorDb: Number(crestFactorDb.toFixed(1)),
      dynamicSpreadDb: Number(dynamicSpreadDb.toFixed(1)),
      noiseFloorDb: Number(noiseFloorDb.toFixed(1)),
      clippedSamples,
      effectiveBandwidthHz,
      spectralCentroidHz,
      hfArtifactIndex,
      vocalReverbTailIndex,
      stereoCorrelation: Number(stereoCorrelation.toFixed(2)),
      lowEndMonoCorrelation: Number(lowEndMonoCorrelation.toFixed(2)),
      midPhaseCorrelation: Number(midPhaseCorrelation.toFixed(2)),
      highPhaseCorrelation: Number(highPhaseCorrelation.toFixed(2)),
      phasePolarityInverted,
      stereoWidthPct: Number(stereoWidthPct.toFixed(1)),
      monoLossDb: Number(monoLossDb.toFixed(1)),
      centerVocalBandPct,
      transientPunchDb: Number(transientPunchDb.toFixed(1)),
      bands,
      logSpectrumDb,
      midLogSpectrumDb,
      logSpectrumFreqs: LOG_FREQS,
      spectrogram,
      waveformPeaks,
      radar,
      baseTechnicalScore,
      technicalScore: baseTechnicalScore,
      warnings,
      strengths,
    },
    excerptStartSec,
    excerptEndSec,
  };
}

/**
 * Compares a separated instrumental directly against the Reference Original Mix (with vocals).
 * Computes time alignment offset (±500ms), bass-band level matching, vocal attenuation in Mid 300-4000 Hz,
 * instrumental retention outside the vocal band, and the 128-point delta spectrum curve.
 */
export function computeReferenceComparison(
  instBuffer: AudioBuffer,
  instMetrics: TrackMetrics,
  origBuffer: AudioBuffer,
  origMetrics: TrackMetrics
): { comparison: ReferenceComparison; updatedScore: number; updatedVocalPocket: number } {
  const sr = Math.min(instBuffer.sampleRate, origBuffer.sampleRate);
  const hopInst = Math.max(1, Math.floor(instBuffer.sampleRate * 0.01));
  const hopOrig = Math.max(1, Math.floor(origBuffer.sampleRate * 0.01));
  const frames = Math.min(
    2000,
    Math.floor(instBuffer.length / hopInst),
    Math.floor(origBuffer.length / hopOrig)
  );

  let bestLagFrames = 0;
  if (frames > 150 && sr >= 8000) {
    const envInst = new Float32Array(frames);
    const envOrig = new Float32Array(frames);
    const instL = instBuffer.getChannelData(0);
    const origL = origBuffer.getChannelData(0);

    for (let f = 0; f < frames; f++) {
      let sI = 0;
      const startI = f * hopInst;
      for (let k = 0; k < hopInst; k += 4) sI += Math.abs(instL[startI + k] ?? 0);
      envInst[f] = sI;

      let sO = 0;
      const startO = f * hopOrig;
      for (let k = 0; k < hopOrig; k += 4) sO += Math.abs(origL[startO + k] ?? 0);
      envOrig[f] = sO;
    }

    let bestCorr = -1;
    for (let lag = -50; lag <= 50; lag++) {
      let corr = 0;
      for (let f = 50; f < frames - 50; f++) {
        corr += envInst[f] * envOrig[f + lag];
      }
      if (corr > bestCorr) {
        bestCorr = corr;
        bestLagFrames = lag;
      }
    }
  }
  const offsetMs = bestLagFrames * 10;

  let bassDiffSum = 0;
  let bassCount = 0;
  for (let i = 0; i < LOG_FREQS.length; i++) {
    const f = LOG_FREQS[i];
    if (f >= 60 && f <= 200) {
      bassDiffSum += instMetrics.logSpectrumDb[i] - origMetrics.logSpectrumDb[i];
      bassCount++;
    }
  }
  const bassGainMatchDb = Number(
    clamp(bassCount > 0 ? bassDiffSum / bassCount : 0, -18, 18).toFixed(1)
  );

  const deltaSpectrumDb = LOG_FREQS.map((_, i) =>
    Number((instMetrics.logSpectrumDb[i] - (origMetrics.logSpectrumDb[i] + bassGainMatchDb)).toFixed(1))
  );

  let origMidLinear = 0;
  let instMidLinear = 0;
  for (let i = 0; i < LOG_FREQS.length; i++) {
    const f = LOG_FREQS[i];
    if (f >= 300 && f <= 4000) {
      origMidLinear += Math.pow(10, (origMetrics.midLogSpectrumDb[i] + bassGainMatchDb) / 10);
      instMidLinear += Math.pow(10, instMetrics.midLogSpectrumDb[i] / 10);
    }
  }
  const vocalAttenuationDb = Number(
    clamp(10 * Math.log10(Math.max(origMidLinear, 1e-12) / Math.max(instMidLinear, 1e-12)), -6, 30).toFixed(1)
  );

  let deviationSum = 0;
  let retentionBins = 0;
  for (let i = 0; i < LOG_FREQS.length; i++) {
    const f = LOG_FREQS[i];
    if ((f >= 60 && f <= 250) || (f >= 4000 && f <= 16000)) {
      deviationSum += Math.abs(deltaSpectrumDb[i]);
      retentionBins++;
    }
  }
  const meanDevDb = retentionBins > 0 ? deviationSum / retentionBins : 6;
  const instrumentalRetentionPct = Math.round(clamp(100 - meanDevDb * 5.2, 15, 100));

  const attenuationScore = clamp((vocalAttenuationDb / 9.5) * 85, 0, 95);
  const vocalBleedIndex = Math.round(
    clamp(100 - attenuationScore + Math.max(0, instMetrics.centerVocalBandPct - 24) * 1.4, 2, 100)
  );

  const updatedVocalPocket = clamp(
    Math.round((100 - vocalBleedIndex) * 0.65 + instrumentalRetentionPct * 0.35),
    15,
    100
  );

  const r = instMetrics.radar;
  const updatedScore = Math.round(
    updatedVocalPocket * 0.3 +
      r.paMonoSafety * 0.18 +
      r.clarity * 0.18 +
      r.rhythmPunch * 0.14 +
      r.headroom * 0.12 +
      r.bandwidth * 0.08
  );

  return {
    comparison: {
      offsetMs,
      bassGainMatchDb,
      vocalAttenuationDb,
      vocalBleedIndex,
      instrumentalRetentionPct,
      deltaSpectrumDb,
    },
    updatedScore,
    updatedVocalPocket,
  };
}

export async function extractExcerptWavBase64(
  buffer: AudioBuffer,
  startSec: number,
  endSec: number
): Promise<string> {
  const targetSampleRate = Math.min(buffer.sampleRate, 44100);
  const clipDuration = Math.max(1, Math.min(16, Math.min(buffer.duration - startSec, endSec - startSec)));
  const frameCount = Math.max(1024, Math.floor(clipDuration * targetSampleRate));
  const numChannels = Math.min(2, buffer.numberOfChannels);

  const offline = new OfflineAudioContext(numChannels, frameCount, targetSampleRate);
  const src = offline.createBufferSource();
  src.buffer = buffer;
  src.connect(offline.destination);
  src.start(0, Math.max(0, startSec), clipDuration);

  const rendered = await offline.startRendering();
  const wavBytes = encodeWav16Bit(rendered);

  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < wavBytes.length; i += chunkSize) {
    binary += String.fromCharCode(...wavBytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function encodeWav16Bit(audioBuffer: AudioBuffer): Uint8Array {
  const numChannels = audioBuffer.numberOfChannels;
  const sampleRate = audioBuffer.sampleRate;
  const numSamples = audioBuffer.length;
  const dataSize = numSamples * numChannels * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeString = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeString(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * 2, true);
  view.setUint16(32, numChannels * 2, true);
  view.setUint16(34, 16, true);
  writeString(36, 'data');
  view.setUint32(40, dataSize, true);

  const channels: Float32Array[] = [];
  for (let c = 0; c < numChannels; c++) {
    channels.push(audioBuffer.getChannelData(c));
  }

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    for (let c = 0; c < numChannels; c++) {
      const sample = clamp(channels[c][i], -1, 1);
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      offset += 2;
    }
  }

  return new Uint8Array(buffer);
}

export function audioBufferToWavBlob(audioBuffer: AudioBuffer): Blob {
  const bytes = encodeWav16Bit(audioBuffer);
  const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  return new Blob([arrayBuffer], { type: 'audio/wav' });
}
