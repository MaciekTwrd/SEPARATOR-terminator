import { audioBufferToWavBlob } from './audioAnalyzer';

export interface SynthesizedDemoPreset {
  name: string;
  formatLabel: string;
  buffer: AudioBuffer;
  blob: Blob;
  isReference?: boolean;
}

/**
 * Generates a Reference Original Mix (with centered lead vocal melody) plus
 * three separated instrumental versions for instant testing of BPM/Key,
 * vocal-bleed comparison vs original, A/B switching, and LRC rehearsal mode.
 */
export async function generateSyntheticInstrumentalDemos(): Promise<SynthesizedDemoPreset[]> {
  const sampleRate = 44100;
  const duration = 14;

  const presets: Array<{
    name: string;
    formatLabel: string;
    lowpassHz: number | null;
    artifactDepth: number;
    driveGain: number;
    stereoWidth: number;
    vocalGhostLevel: number;
    bassPhaseInvert: boolean;
    isReference?: boolean;
  }> = [
    {
      name: 'Oryginał Referencyjny (z wokalem)',
      formatLabel: 'WAV 44.1 kHz (Synteza)',
      lowpassHz: null,
      artifactDepth: 0,
      driveGain: 1.0,
      stereoWidth: 0.9,
      vocalGhostLevel: 0.42,
      bassPhaseInvert: false,
      isReference: true,
    },
    {
      name: 'Demo A — Scena / Karaoke HQ (Czysty podkład)',
      formatLabel: 'WAV 44.1 kHz (Synteza)',
      lowpassHz: null,
      artifactDepth: 0,
      driveGain: 1.0,
      stereoWidth: 0.9,
      vocalGhostLevel: 0,
      bassPhaseInvert: false,
    },
    {
      name: 'Demo B — Artefakty HF + problem fazy basu PA',
      formatLabel: 'WAV 44.1 kHz (Synteza)',
      lowpassHz: 15200,
      artifactDepth: 0.45,
      driveGain: 1.15,
      stereoWidth: 0.72,
      vocalGhostLevel: 0.08,
      bassPhaseInvert: true,
    },
    {
      name: 'Demo C — Przebicie wokalu + przester (Nie na scenę)',
      formatLabel: 'WAV 44.1 kHz (Synteza)',
      lowpassHz: 11200,
      artifactDepth: 0.75,
      driveGain: 2.35,
      stereoWidth: 0.28,
      vocalGhostLevel: 0.24,
      bassPhaseInvert: false,
    },
  ];

  const results: SynthesizedDemoPreset[] = [];

  for (const preset of presets) {
    const ctx = new OfflineAudioContext(2, sampleRate * duration, sampleRate);
    const length = sampleRate * duration;

    const masterGain = ctx.createGain();
    masterGain.gain.value = 0.72;

    let lastNode: AudioNode = masterGain;

    if (preset.lowpassHz !== null) {
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = preset.lowpassHz;
      lp.Q.value = 1.4;
      lastNode.connect(lp);
      lastNode = lp;
    }

    if (preset.driveGain > 1.05) {
      const shaper = ctx.createWaveShaper();
      const k = preset.driveGain * 4;
      const curve = new Float32Array(2048);
      for (let i = 0; i < 2048; i++) {
        const x = (i * 2) / 2048 - 1;
        curve[i] = Math.tanh(x * k) / Math.tanh(k);
      }
      shaper.curve = curve;
      lastNode.connect(shaper);
      lastNode = shaper;
    }

    lastNode.connect(ctx.destination);

    // Am -> F -> C -> Dm in A minor (120 BPM)
    const chords = [
      [220.0, 261.63, 329.63, 392.0],
      [174.61, 220.0, 261.63, 349.23],
      [130.81, 196.0, 246.94, 329.63],
      [146.83, 220.0, 261.63, 329.63],
    ];
    const bassNotes = [55.0, 43.65, 65.41, 73.42];

    chords.forEach((chord, barIdx) => {
      const barStart = barIdx * 3.5;
      chord.forEach((freq, voiceIdx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        const pan = ctx.createStereoPanner();
        osc.type = voiceIdx % 2 === 0 ? 'triangle' : 'sawtooth';
        osc.frequency.value = freq;

        const filter = ctx.createBiquadFilter();
        filter.type = 'lowpass';
        filter.frequency.value = 2200;

        const panPos = ((voiceIdx / (chord.length - 1)) * 2 - 1) * 0.65 * preset.stereoWidth;
        pan.pan.value = panPos;

        gain.gain.setValueAtTime(0.0001, barStart);
        gain.gain.linearRampToValueAtTime(0.08, barStart + 0.12);
        gain.gain.exponentialRampToValueAtTime(0.038, barStart + 3.3);
        gain.gain.linearRampToValueAtTime(0.0001, barStart + 3.48);

        osc.connect(filter);
        filter.connect(gain);
        gain.connect(pan);
        pan.connect(masterGain);

        osc.start(barStart);
        osc.stop(barStart + 3.5);
      });

      for (let step = 0; step < 7; step++) {
        const t = barStart + step * 0.5;
        if (t >= duration) break;
        const bassOsc = ctx.createOscillator();
        const bassGain = ctx.createGain();
        bassOsc.type = 'sine';
        bassOsc.frequency.value = bassNotes[barIdx] * (step === 6 ? 1.5 : 1);
        bassGain.gain.setValueAtTime(0.001, t);
        bassGain.gain.linearRampToValueAtTime(0.34, t + 0.02);
        bassGain.gain.exponentialRampToValueAtTime(0.01, t + 0.44);
        bassOsc.connect(bassGain);

        if (preset.bassPhaseInvert) {
          const splitter = ctx.createChannelMerger(2);
          const inv = ctx.createGain();
          inv.gain.value = -0.85;
          bassGain.connect(splitter, 0, 0);
          bassGain.connect(inv);
          inv.connect(splitter, 0, 1);
          splitter.connect(masterGain);
        } else {
          bassGain.connect(masterGain);
        }

        bassOsc.start(t);
        bassOsc.stop(t + 0.46);
      }
    });

    const noiseBuffer = ctx.createBuffer(2, sampleRate * 0.2, sampleRate);
    for (let c = 0; c < 2; c++) {
      const ch = noiseBuffer.getChannelData(c);
      for (let i = 0; i < ch.length; i++) {
        ch[i] = Math.random() * 2 - 1;
      }
    }

    for (let beat = 0; beat < 28; beat++) {
      const t = beat * 0.5;
      if (t >= duration - 0.1) break;

      if (beat % 2 === 0) {
        const kick = ctx.createOscillator();
        const kGain = ctx.createGain();
        kick.type = 'sine';
        kick.frequency.setValueAtTime(125, t);
        kick.frequency.exponentialRampToValueAtTime(42, t + 0.11);
        kGain.gain.setValueAtTime(0.46, t);
        kGain.gain.exponentialRampToValueAtTime(0.001, t + 0.25);
        kick.connect(kGain);
        kGain.connect(masterGain);
        kick.start(t);
        kick.stop(t + 0.26);
      } else {
        const snare = ctx.createBufferSource();
        snare.buffer = noiseBuffer;
        const bp = ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.frequency.value = 1850;
        const sGain = ctx.createGain();
        sGain.gain.setValueAtTime(0.24, t);
        sGain.gain.exponentialRampToValueAtTime(0.001, t + 0.14);
        snare.connect(bp);
        bp.connect(sGain);
        sGain.connect(masterGain);
        snare.start(t);
        snare.stop(t + 0.16);
      }

      for (let sub = 0; sub < 2; sub++) {
        const ht = t + sub * 0.25;
        if (ht >= duration - 0.05) break;
        const hat = ctx.createBufferSource();
        hat.buffer = noiseBuffer;
        const hp = ctx.createBiquadFilter();
        hp.type = 'highpass';
        hp.frequency.value = 6500;
        const hGain = ctx.createGain();
        const hPan = ctx.createStereoPanner();
        hPan.pan.value = (sub === 0 ? 0.35 : -0.35) * preset.stereoWidth;
        const flutter = preset.artifactDepth > 0 ? 1 - preset.artifactDepth * 0.65 * Math.abs(Math.sin(ht * 29)) : 1;
        hGain.gain.setValueAtTime(0.14 * flutter, ht);
        hGain.gain.exponentialRampToValueAtTime(0.001, ht + 0.055);
        hat.connect(hp);
        hp.connect(hGain);
        hGain.connect(hPan);
        hPan.connect(masterGain);
        hat.start(ht);
        hat.stop(ht + 0.07);
      }
    }

    // Lead vocal melody (full in Original Reference, partial bleed in B/C, silent in A)
    if (preset.vocalGhostLevel > 0) {
      const melody = [440, 523.25, 493.88, 440, 392, 440, 523.25, 587.33, 523.25, 493.88, 440, 392];
      for (let n = 0; n < melody.length; n++) {
        const t = 0.75 + n * 1.05;
        if (t >= duration - 0.5) break;
        const vOsc = ctx.createOscillator();
        const vFilter = ctx.createBiquadFilter();
        const vGain = ctx.createGain();
        vOsc.type = 'sawtooth';
        vOsc.frequency.setValueAtTime(melody[n], t);
        vFilter.type = 'bandpass';
        vFilter.frequency.value = 1750;
        vFilter.Q.value = 3.2;
        vGain.gain.setValueAtTime(0.001, t);
        vGain.gain.linearRampToValueAtTime(preset.vocalGhostLevel, t + 0.06);
        vGain.gain.exponentialRampToValueAtTime(0.001, t + 0.65);
        vOsc.connect(vFilter);
        vFilter.connect(vGain);
        vGain.connect(masterGain);
        vOsc.start(t);
        vOsc.stop(t + 0.68);
      }
    }

    const rendered = await ctx.startRendering();

    if (preset.artifactDepth > 0) {
      const l = rendered.getChannelData(0);
      const r = rendered.getChannelData(1);
      for (let i = 1; i < length; i++) {
        const t = i / sampleRate;
        const gate = 1 - preset.artifactDepth * 0.35 * (0.5 + 0.5 * Math.sin(2 * Math.PI * 19 * t + Math.sin(t * 7)));
        const diffL = l[i] - l[i - 1];
        const diffR = r[i] - r[i - 1];
        l[i] = l[i - 1] + diffL * gate;
        r[i] = r[i - 1] + diffR * gate;
      }
    }

    const blob = audioBufferToWavBlob(rendered);
    results.push({
      name: preset.name,
      formatLabel: preset.formatLabel,
      buffer: rendered,
      blob,
      isReference: preset.isReference,
    });
  }

  return results;
}
