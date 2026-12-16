import type { StageExportOptions, StageExportProfile } from '../types/audio';
import { audioBufferToWavBlob } from './audioAnalyzer';

/**
 * Estimates low-end (<160 Hz) L/R phase correlation directly on an AudioBuffer
 * so out-of-phase sub-bass can be phase-aligned prior to mono summing.
 */
function measureLowEndCorrelation(buffer: AudioBuffer): number {
  if (buffer.numberOfChannels < 2) return 1;
  const left = buffer.getChannelData(0);
  const right = buffer.getChannelData(1);
  const sr = buffer.sampleRate;
  const len = Math.min(left.length, sr * 25); // up to 25s scan
  const alpha = (2 * Math.PI * 160) / (sr + 2 * Math.PI * 160);

  let lpL = 0;
  let lpR = 0;
  let sumLR = 0;
  let sumL2 = 0;
  let sumR2 = 0;

  for (let i = 0; i < len; i++) {
    lpL += alpha * (left[i] - lpL);
    lpR += alpha * (right[i] - lpR);
    sumLR += lpL * lpR;
    sumL2 += lpL * lpL;
    sumR2 += lpR * lpR;
  }

  if (sumL2 <= 1e-12 || sumR2 <= 1e-12) return 1;
  return Math.max(-1, Math.min(1, sumLR / Math.sqrt(sumL2 * sumR2)));
}

/**
 * Computes 4x oversampled True Peak (linear) via Catmull-Rom cubic interpolation.
 */
function measureTruePeakLinear(buffer: AudioBuffer): number {
  let maxPeak = 0;
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const ch = buffer.getChannelData(c);
    for (let i = 0; i < ch.length; i++) {
      const a = Math.abs(ch[i]);
      if (a > maxPeak) maxPeak = a;
    }
  }
  const threshold = Math.max(0.15, maxPeak * 0.45);
  let truePeak = maxPeak;

  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const ch = buffer.getChannelData(c);
    for (let i = 1; i < ch.length - 2; i++) {
      const p1 = ch[i];
      const p2 = ch[i + 1];
      if (Math.abs(p1) < threshold && Math.abs(p2) < threshold) continue;
      const p0 = ch[i - 1];
      const p3 = ch[i + 2];

      for (let sub = 1; sub <= 3; sub++) {
        const t = sub * 0.25;
        const t2 = t * t;
        const t3 = t2 * t;
        const val =
          0.5 *
          (2 * p1 +
            (-p0 + p2) * t +
            (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
            (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
        const absVal = Math.abs(val);
        if (absVal > truePeak) truePeak = absVal;
      }
    }
  }
  return truePeak;
}

/**
 * Exports a stage-ready 16-bit WAV tailored to the selected live/karaoke profile:
 * - 'raw': exact PCM WAV without EQ, phase change, or limiting
 * - 'karaoke': -1.5 dB mic pocket at 2.5 kHz + optional bass phase fix + -1.0 dBTP True-Peak safe limit
 * - 'pa_large': LR4 phase-coherent crossover (<120 Hz mono with anti-cancellation phase alignment)
 *               + -2.0 dB mic pocket at 2.5 kHz + -1.0 dBTP True-Peak safe limit
 */
export async function exportStageMasterWav(
  sourceBuffer: AudioBuffer,
  profile: StageExportProfile,
  options: StageExportOptions = {}
): Promise<Blob> {
  if (profile === 'raw') {
    return audioBufferToWavBlob(sourceBuffer);
  }

  const fixBassPhase = options.fixBassPhase ?? profile === 'pa_large';
  const sampleRate = sourceBuffer.sampleRate;
  const length = sourceBuffer.length;
  const channels = Math.min(2, sourceBuffer.numberOfChannels);
  const lowCorr = channels === 2 && fixBassPhase ? measureLowEndCorrelation(sourceBuffer) : 1;

  let processed: AudioBuffer;

  if (profile === 'pa_large' && channels === 2) {
    // Render LR4 Low-Pass (<120 Hz) keeping separate L and R channels first so we can phase-align before mono sum!
    const lowCtx = new OfflineAudioContext(2, length, sampleRate);
    const lowSrc = lowCtx.createBufferSource();
    lowSrc.buffer = sourceBuffer;
    const lp1 = lowCtx.createBiquadFilter();
    lp1.type = 'lowpass';
    lp1.frequency.value = 120;
    lp1.Q.value = 0.7071;
    const lp2 = lowCtx.createBiquadFilter();
    lp2.type = 'lowpass';
    lp2.frequency.value = 120;
    lp2.Q.value = 0.7071;
    lowSrc.connect(lp1);
    lp1.connect(lp2);
    lp2.connect(lowCtx.destination);
    lowSrc.start(0);
    const lowRendered = await lowCtx.startRendering();

    // Render LR4 High-Pass (>=120 Hz) + -2.0 dB mic pocket at 2.5 kHz
    const highCtx = new OfflineAudioContext(2, length, sampleRate);
    const highSrc = highCtx.createBufferSource();
    highSrc.buffer = sourceBuffer;
    const hp1 = highCtx.createBiquadFilter();
    hp1.type = 'highpass';
    hp1.frequency.value = 120;
    hp1.Q.value = 0.7071;
    const hp2 = highCtx.createBiquadFilter();
    hp2.type = 'highpass';
    hp2.frequency.value = 120;
    hp2.Q.value = 0.7071;
    const micDip = highCtx.createBiquadFilter();
    micDip.type = 'peaking';
    micDip.frequency.value = 2500;
    micDip.Q.value = 1.0;
    micDip.gain.value = -2.0;

    highSrc.connect(hp1);
    hp1.connect(hp2);
    hp2.connect(micDip);
    micDip.connect(highCtx.destination);
    highSrc.start(0);
    const highRendered = await highCtx.startRendering();

    const outCtx = new OfflineAudioContext(2, length, sampleRate);
    processed = outCtx.createBuffer(2, length, sampleRate);

    const lowL = lowRendered.getChannelData(0);
    const lowR = lowRendered.getChannelData(1);
    const highL = highRendered.getChannelData(0);
    const highR = highRendered.getChannelData(1);
    const outL = processed.getChannelData(0);
    const outR = processed.getChannelData(1);

    // Phase-aligned mono sub-bass synthesis:
    // If L and R bass are inverted (lowCorr < -0.2), invert R during bass mono sum so bass is recovered cleanly!
    const rPolarity = fixBassPhase && lowCorr < -0.2 ? -1 : 1;

    for (let i = 0; i < length; i++) {
      let monoLow: number;
      if (fixBassPhase && lowCorr >= -0.2 && lowCorr < 0.35) {
        // Orthogonal/uncorrelated stereo bass: preserve energy without cancellation
        monoLow = Math.abs(lowL[i]) >= Math.abs(lowR[i]) ? lowL[i] : lowR[i];
      } else {
        monoLow = 0.5 * (lowL[i] + rPolarity * lowR[i]);
      }
      outL[i] = monoLow + highL[i];
      outR[i] = monoLow + highR[i];
    }
  } else {
    // 'karaoke' profile (or mono source): -1.5 dB mic pocket at 2.5 kHz + optional sub-bass phase fix
    const ctx = new OfflineAudioContext(channels, length, sampleRate);
    const src = ctx.createBufferSource();
    src.buffer = sourceBuffer;
    const micDip = ctx.createBiquadFilter();
    micDip.type = 'peaking';
    micDip.frequency.value = 2500;
    micDip.Q.value = 1.1;
    micDip.gain.value = profile === 'pa_large' ? -2.0 : -1.5;
    src.connect(micDip);
    micDip.connect(ctx.destination);
    src.start(0);
    processed = await ctx.startRendering();

    if (fixBassPhase && channels === 2 && lowCorr < -0.2) {
      // Polarity-invert only low-pass portion of R if bass phase was inverted
      const chL = processed.getChannelData(0);
      const chR = processed.getChannelData(1);
      const alpha = (2 * Math.PI * 140) / (sampleRate + 2 * Math.PI * 140);
      let lpR = 0;
      for (let i = 0; i < length; i++) {
        lpR += alpha * (chR[i] - lpR);
        chR[i] = chR[i] - 2 * lpR; // flips sign of <140 Hz band in R to align with L
        if (!Number.isFinite(chL[i])) chL[i] = 0;
      }
    }
  }

  // Normalize True Peak (4x oversampled) safely to -1.0 dBTP (0.89125)
  const truePeak = measureTruePeakLinear(processed);
  if (truePeak > 1e-5) {
    const targetTruePeak = Math.pow(10, -1.0 / 20);
    const scale = targetTruePeak / truePeak;
    for (let c = 0; c < processed.numberOfChannels; c++) {
      const ch = processed.getChannelData(c);
      for (let i = 0; i < ch.length; i++) {
        ch[i] = ch[i] * scale;
      }
    }
  }

  return audioBufferToWavBlob(processed);
}

/**
 * Local browser fallback vocal reducer (Mid-Side cancellation + bass preservation below 165 Hz).
 * Used when MVSEP_API_KEY is not configured or for instant offline preview.
 */
export async function separateVocalLocallyFallback(
  sourceBuffer: AudioBuffer
): Promise<AudioBuffer> {
  const sampleRate = sourceBuffer.sampleRate;
  const length = sourceBuffer.length;
  const channels = sourceBuffer.numberOfChannels;

  if (channels < 2) {
    const ctx = new OfflineAudioContext(1, length, sampleRate);
    const src = ctx.createBufferSource();
    src.buffer = sourceBuffer;
    const notch = ctx.createBiquadFilter();
    notch.type = 'peaking';
    notch.frequency.value = 1800;
    notch.Q.value = 0.75;
    notch.gain.value = -9;
    src.connect(notch);
    notch.connect(ctx.destination);
    src.start(0);
    return ctx.startRendering();
  }

  const lowCtx = new OfflineAudioContext(2, length, sampleRate);
  const lowSrc = lowCtx.createBufferSource();
  lowSrc.buffer = sourceBuffer;
  const lp = lowCtx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.value = 165;
  lp.Q.value = 0.7071;
  lowSrc.connect(lp);
  lp.connect(lowCtx.destination);
  lowSrc.start(0);
  const lowBuf = await lowCtx.startRendering();

  const highCtx = new OfflineAudioContext(2, length, sampleRate);
  const highSrc = highCtx.createBufferSource();
  highSrc.buffer = sourceBuffer;
  const hp = highCtx.createBiquadFilter();
  hp.type = 'highpass';
  hp.frequency.value = 165;
  hp.Q.value = 0.7071;
  highSrc.connect(hp);
  hp.connect(highCtx.destination);
  highSrc.start(0);
  const highBuf = await highCtx.startRendering();

  const outCtx = new OfflineAudioContext(2, length, sampleRate);
  const outBuf = outCtx.createBuffer(2, length, sampleRate);

  const lowL = lowBuf.getChannelData(0);
  const lowR = lowBuf.getChannelData(1);
  const highL = highBuf.getChannelData(0);
  const highR = highBuf.getChannelData(1);
  const outL = outBuf.getChannelData(0);
  const outR = outBuf.getChannelData(1);

  for (let i = 0; i < length; i++) {
    const side = highL[i] - highR[i];
    const residualMid = 0.08 * (highL[i] + highR[i]);
    outL[i] = lowL[i] + 0.75 * side + residualMid;
    outR[i] = lowR[i] - 0.75 * side + residualMid;
  }

  const truePeak = measureTruePeakLinear(outBuf);
  if (truePeak > 1e-5) {
    const scale = 0.89125 / truePeak;
    for (let i = 0; i < length; i++) {
      outL[i] *= scale;
      outR[i] *= scale;
    }
  }

  return outBuf;
}
