import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MVSEP_API_BASE = 'https://mvsep.com/api';
const ALLOWED_AUDIO_EXT = new Set(['.wav', '.flac', '.mp3', '.ogg', '.m4a', '.aac', '.opus', '.webm']);
const MAX_UPLOAD_BYTES = 120 * 1024 * 1024; // 120 MB
const MAX_MVSEP_DOWNLOAD_BYTES = 150 * 1024 * 1024; // 150 MB
const MAX_AI_WAV_BASE64_CHARS = 8_500_000;

interface TrackPayload {
  id: string;
  name: string;
  wavBase64: string;
  excerptStartSec: number;
  excerptEndSec: number;
  dspSummary: {
    sampleRate: number;
    channels: number;
    bpm: number;
    musicalKey: string;
    camelotKey: string;
    integratedLufs?: number;
    truePeakDb?: number;
    truePeakOvers?: number;
    vocalReverbTailIndex?: number;
    integratedRmsDb: number;
    samplePeakDb: number;
    crestFactorDb: number;
    effectiveBandwidthHz: number;
    hfArtifactIndex: number;
    stereoCorrelation: number;
    lowEndMonoCorrelation: number;
    monoLossDb: number;
    centerVocalBandPct: number;
    transientPunchDb: number;
    clippedSamples: number;
    technicalScore: number;
    referenceComparison?: {
      offsetMs: number;
      vocalAttenuationDb: number;
      vocalBleedIndex: number;
      instrumentalRetentionPct: number;
    };
  };
}

interface ReferencePayload {
  name: string;
  wavBase64: string;
  bpm: number;
  musicalKey: string;
  camelotKey: string;
  excerptStartSec: number;
  excerptEndSec: number;
}

interface MvsepAlgorithmRaw {
  render_id?: number;
  id?: number;
  name?: string;
  algorithm_group_id?: number;
  algorithm_fields?: Array<{
    name?: string;
    text?: string;
    options?: Record<string, string> | string[];
  }>;
}

interface CachedAlgorithms {
  fetchedAt: number;
  items: MvsepAlgorithmRaw[];
}

let cachedAlgorithms: CachedAlgorithms | null = null;

// Simple in-memory sliding-window rate limiter per IP + bucket
const rateLimitStore = new Map<string, number[]>();

function checkRateLimit(bucket: string, ip: string, maxRequests: number, windowMs: number): boolean {
  const key = `${bucket}:${ip || 'local'}`;
  const now = Date.now();
  const prev = (rateLimitStore.get(key) ?? []).filter((ts) => now - ts < windowMs);
  if (prev.length >= maxRequests) {
    rateLimitStore.set(key, prev);
    return false;
  }
  prev.push(now);
  rateLimitStore.set(key, prev);
  if (rateLimitStore.size > 500) {
    for (const [k, list] of rateLimitStore.entries()) {
      const fresh = list.filter((ts) => now - ts < windowMs);
      if (fresh.length === 0) rateLimitStore.delete(k);
    }
  }
  return true;
}

const REPORT_SCHEMA = {
  type: 'object',
  properties: {
    winnerTrackId: { type: 'string' },
    winnerTrackName: { type: 'string' },
    ranking: {
      type: 'array',
      items: { type: 'string' },
      description: 'Lista ID ścieżek od najlepszej do najsłabszej pod kątem śpiewania na żywo i karaoke.',
    },
    executiveSummary: { type: 'string' },
    detailedComparison: { type: 'string' },
    recommendation: { type: 'string' },
    tracks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          trackId: { type: 'string' },
          trackName: { type: 'string' },
          vocalBleedScore: { type: 'number' },
          vocalBleedNotes: { type: 'string' },
          separationArtifactsScore: { type: 'number' },
          artifactsNotes: { type: 'string' },
          instrumentClarityScore: { type: 'number' },
          clarityNotes: { type: 'string' },
          overallPerceptualScore: { type: 'number' },
          bestUseCase: { type: 'string' },
          summaryVerdict: { type: 'string' },
          pros: { type: 'array', items: { type: 'string' } },
          cons: { type: 'array', items: { type: 'string' } },
        },
        required: [
          'trackId',
          'trackName',
          'vocalBleedScore',
          'vocalBleedNotes',
          'separationArtifactsScore',
          'artifactsNotes',
          'instrumentClarityScore',
          'clarityNotes',
          'overallPerceptualScore',
          'bestUseCase',
          'summaryVerdict',
          'pros',
          'cons',
        ],
      },
    },
  },
  required: [
    'winnerTrackId',
    'winnerTrackName',
    'ranking',
    'executiveSummary',
    'detailedComparison',
    'recommendation',
    'tracks',
  ],
};

const MVSEP_CHOICE_SCHEMA = {
  type: 'object',
  properties: {
    sepType: { type: 'integer' },
    modelName: { type: 'string' },
    addOpt1: { type: 'integer' },
    addOpt2: { type: 'integer' },
    addOpt3: { type: 'integer' },
    rationale: { type: 'string' },
  },
  required: ['sepType', 'modelName', 'rationale'],
};

function stripJsonFences(text: string): string {
  return text
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}

function hasValidAudioMagicBytes(buf: Buffer): boolean {
  if (!buf || buf.length < 12) return false;
  // RIFF....WAVE
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x41 &&
    buf[10] === 0x56 &&
    buf[11] === 0x45
  ) {
    return true;
  }
  // fLaC
  if (buf[0] === 0x66 && buf[1] === 0x4c && buf[2] === 0x61 && buf[3] === 0x43) return true;
  // OggS
  if (buf[0] === 0x4f && buf[1] === 0x67 && buf[2] === 0x67 && buf[3] === 0x53) return true;
  // ID3 tag or MPEG / ADTS AAC frame sync (0xFF 0xE0+)
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return true;
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return true;
  // ISO BMFF / M4A / MP4 ('ftyp' at bytes 4..7)
  if (buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) return true;
  // WebM / Matroska EBML header (1A 45 DF A3)
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return true;
  // AIFF / FORM
  if (buf[0] === 0x46 && buf[1] === 0x4f && buf[2] === 0x52 && buf[3] === 0x4d) return true;

  return false;
}

function isPrivateOrBlockedIp(ip: string): boolean {
  const clean = ip.replace(/^::ffff:/i, '');
  if (!net.isIP(clean)) return true;
  if (clean === '::1' || clean === '::') return true;
  if (net.isIPv6(clean)) {
    const lower = clean.toLowerCase();
    return lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80:');
  }
  const parts = clean.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) return true;
  const [a, b] = parts;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

async function isAllowedMvsepDownloadUrl(rawUrl: string): Promise<boolean> {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port && parsed.port !== '443') return false;
    const host = parsed.hostname.toLowerCase();
    if (net.isIP(host)) return false;
    if (host !== 'mvsep.com' && !host.endsWith('.mvsep.com')) return false;

    const resolved = await dns.lookup(host, { all: true });
    if (!resolved || resolved.length === 0) return false;
    for (const addr of resolved) {
      if (isPrivateOrBlockedIp(addr.address)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function fetchMvsepSafeDownload(initialUrl: string): Promise<Response> {
  let currentUrl = initialUrl;
  for (let hop = 0; hop < 3; hop++) {
    const allowed = await isAllowedMvsepDownloadUrl(currentUrl);
    if (!allowed) {
      throw new Error('Niedozwolony lub niebezpieczny adres pobierania pliku.');
    }

    const resp = await fetch(currentUrl, {
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });

    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel();
      const location = resp.headers.get('location');
      if (!location) {
        throw new Error('Niekompletne przekierowanie z serwera MVSEP.');
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    return resp;
  }
  throw new Error('Zbyt wiele przekierowań podczas pobierania z MVSEP.');
}

async function fetchMvsepAlgorithms(): Promise<MvsepAlgorithmRaw[]> {
  const now = Date.now();
  if (
    cachedAlgorithms &&
    cachedAlgorithms.items.length > 0 &&
    now - cachedAlgorithms.fetchedAt < 30 * 60 * 1000
  ) {
    return cachedAlgorithms.items;
  }

  const resp = await fetch(`${MVSEP_API_BASE}/app/algorithms`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(12_000),
  });
  if (!resp.ok) {
    throw new Error(`Nie udało się pobrać listy algorytmów MVSEP (${resp.status}).`);
  }
  const data = (await resp.json()) as unknown;
  const list = Array.isArray(data)
    ? (data as MvsepAlgorithmRaw[])
    : Array.isArray((data as { data?: unknown })?.data)
      ? ((data as { data: MvsepAlgorithmRaw[] }).data)
      : [];

  if (list.length > 0) {
    cachedAlgorithms = { fetchedAt: now, items: list };
  }
  return list;
}

function pickFallbackBestMvsepAlgo(algos: MvsepAlgorithmRaw[]): {
  sepType: number;
  modelName: string;
  addOpt1?: number;
  rationale: string;
} {
  const priorityPatterns = [
    /mel.?band.?roformer/i,
    /bs.?roformer/i,
    /roformer/i,
    /mdx23c/i,
    /htdemucs/i,
    /vocals/i,
  ];

  const vocalAlgos = algos.filter((a) => {
    const name = a.name || '';
    return /vocal|instrumental|roformer|mdx|demucs|karaoke/i.test(name);
  });
  const pool = vocalAlgos.length > 0 ? vocalAlgos : algos;

  for (const rx of priorityPatterns) {
    const match = pool.find((a) => rx.test(a.name || ''));
    if (match) {
      const id = Number(match.render_id ?? match.id ?? 40);
      return {
        sepType: Number.isFinite(id) ? id : 40,
        modelName: match.name || `Model #${id}`,
        rationale:
          'Wybrano nowoczesny model z rodziny RoFormer/MDX z katalogu MVSEP o najwyższej czystości separacji wokalu i niskim poziomie artefaktów fazowych.',
      };
    }
  }

  return {
    sepType: 40,
    modelName: 'BS Roformer (Domyślny wysoka jakość)',
    rationale: 'Wybrano domyślny model o wysokiej separacji wokalu pod podkłady sceniczne.',
  };
}

function pickInstrumentalFileFromMvsep(files: unknown): { url: string; name: string } | null {
  if (!Array.isArray(files)) return null;
  const normalized = files
    .map((f) => {
      const obj = f as Record<string, unknown>;
      const url = typeof obj.url === 'string' ? obj.url : '';
      const label = [obj.type, obj.name, obj.filename]
        .filter((v): v is string => typeof v === 'string')
        .join(' ');
      return { url, label };
    })
    .filter((f) => f.url.length > 0);

  if (normalized.length === 0) return null;

  const inst = normalized.find(
    (f) =>
      /instrumental|accompaniment|other|minus|no_?vocals|instrum/i.test(f.label) &&
      !/^vocals?$/i.test(f.label.trim())
  );
  if (inst) return { url: inst.url, name: inst.label || 'instrumental.wav' };

  const nonVocal = normalized.find((f) => !/\bvocals?\b/i.test(f.label));
  if (nonVocal) return { url: nonVocal.url, name: nonVocal.label || 'instrumental.wav' };

  return { url: normalized[0].url, name: normalized[0].label || 'instrumental.wav' };
}

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });
  app.use(express.json({ limit: '50mb' }));

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_UPLOAD_BYTES },
  });

  app.get('/api/mvsep/capabilities', (_req, res) => {
    const token = process.env.MVSEP_API_KEY;
    res.json({
      hasServerKey: Boolean(token && token.trim().length > 4),
    });
  });

  app.post('/api/mvsep/recommend-and-start', upload.single('audiofile'), async (req, res) => {
    try {
      if (!checkRateLimit('mvsep_create', req.ip || '', 12, 10 * 60 * 1000)) {
        res.status(429).json({
          error: 'Zbyt wiele zadań separacji w krótkim czasie. Odczekaj chwilę przed kolejnym wysłaniem.',
        });
        return;
      }

      const mvsepToken = process.env.MVSEP_API_KEY?.trim();
      if (!mvsepToken) {
        res.status(400).json({
          code: 'MVSEP_KEY_MISSING',
          error:
            'Brak klucza MVSEP_API_KEY w Settings > Secrets. Dodaj swój token z konta mvsep.com lub użyj awaryjnego separatora lokalnego.',
        });
        return;
      }

      const file = req.file;
      if (!file) {
        res.status(400).json({ error: 'Nie przesłano pliku audio do separacji.' });
        return;
      }

      const ext = path.extname(file.originalname || '').toLowerCase();
      if (ext && !ALLOWED_AUDIO_EXT.has(ext) && !file.mimetype.startsWith('audio/')) {
        res.status(400).json({
          error: 'Nieobsługiwany format pliku. Prześlij plik audio (WAV, FLAC, MP3, OGG, M4A).',
        });
        return;
      }

      if (!hasValidAudioMagicBytes(file.buffer)) {
        res.status(400).json({
          error: 'Zawartość pliku nie odpowiada prawidłowemu nagłówkowi audio (WAV, FLAC, MP3, OGG, M4A).',
        });
        return;
      }

      const dspMetaRaw = typeof req.body?.dspMeta === 'string' ? req.body.dspMeta : '{}';
      const excerptBase64 =
        typeof req.body?.excerptWavBase64 === 'string' ? req.body.excerptWavBase64 : '';

      let dspMeta: Record<string, unknown> = {};
      try {
        dspMeta = JSON.parse(dspMetaRaw) as Record<string, unknown>;
      } catch {
        dspMeta = {};
      }

      const algorithms = await fetchMvsepAlgorithms();
      let recommendation = pickFallbackBestMvsepAlgo(algorithms);

      const geminiKey = process.env.GEMINI_API_KEY;
      if (geminiKey && geminiKey !== 'MY_GEMINI_API_KEY' && algorithms.length > 0) {
        try {
          const ai = new GoogleGenAI({
            apiKey: geminiKey,
            httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
          });

          const compactAlgos = algorithms
            .filter((a) =>
              /vocal|instrumental|roformer|mdx|demucs|scnet|bandit|karaoke/i.test(a.name || '')
            )
            .slice(0, 45)
            .map((a) => ({
              sepType: a.render_id ?? a.id,
              name: a.name,
              fields: a.algorithm_fields?.map((fld) => ({
                name: fld.name || fld.text,
                options: fld.options,
              })),
            }));

          const inputs: Array<
            | { type: 'text'; text: string }
            | { type: 'audio'; mime_type: string; data: string }
          > = [
            {
              type: 'text',
              text:
                'Przeanalizuj profil tego utworu i wybierz JEDEN najlepszy model oraz opcje z poniższej listy algorytmów mvsep.com, ' +
                'aby uzyskać możliwie najczystszy instrumental do śpiewania na żywo i karaoke (zero wycieku wokalu, brak metalicznej góry, pełny bas).\n' +
                `Parametry DSP utworu: ${JSON.stringify(dspMeta)}\n` +
                `Dostępne algorytmy MVSEP: ${JSON.stringify(compactAlgos)}\n` +
                'Zwróć dokładny sepType (ID z listy), modelName, opcjonalne addOpt1/addOpt2/addOpt3 (liczby całkowite pasujące do kluczy z fields.options, jeśli dany model ich wymaga) oraz krótkie uzasadnienie po polsku (rationale).',
            },
          ];

          if (excerptBase64 && excerptBase64.length < 6_000_000) {
            inputs.push({
              type: 'audio',
              mime_type: 'audio/wav',
              data: excerptBase64,
            });
          }

          const interaction = await ai.interactions.create({
            model: 'gemini-4-hydrogen',
            system_instruction:
              'Jesteś ekspertem od separacji stemów audio na platformie MVSEP. Wybierasz zawsze dokładne numeryczne ID z przekazanej listy algorytmów.',
            input: inputs,
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema: MVSEP_CHOICE_SCHEMA,
            },
            store: false,
          });

          const rawChoice = interaction.output_text?.trim();
          if (rawChoice) {
            const parsedChoice = JSON.parse(stripJsonFences(rawChoice)) as {
              sepType?: number;
              modelName?: string;
              addOpt1?: number;
              addOpt2?: number;
              addOpt3?: number;
              rationale?: string;
            };
            const validMatch = algorithms.find(
              (a) => Number(a.render_id ?? a.id) === Number(parsedChoice.sepType)
            );
            if (validMatch) {
              recommendation = {
                sepType: Number(validMatch.render_id ?? validMatch.id),
                modelName: validMatch.name || parsedChoice.modelName || 'Model MVSEP',
                addOpt1:
                  typeof parsedChoice.addOpt1 === 'number' && Number.isInteger(parsedChoice.addOpt1)
                    ? parsedChoice.addOpt1
                    : undefined,
                rationale: parsedChoice.rationale || recommendation.rationale,
              };
            }
          }
        } catch (aiErr) {
          console.warn('Gemini MVSEP algorithm selection fallback:', aiErr);
        }
      }

      const form = new FormData();
      const safeBytes = new Uint8Array(file.buffer);
      const rawBase = path.basename(file.originalname || 'track.wav').replace(/[^a-zA-Z0-9._-]/g, '_');
      const safeName = !rawBase || rawBase === '.' || rawBase === '..' ? 'track.wav' : rawBase;
      const audioBlob = new Blob([safeBytes], {
        type: file.mimetype || 'application/octet-stream',
      });
      form.append('audiofile', audioBlob, safeName);
      form.append('api_token', mvsepToken);
      form.append('sep_type', String(recommendation.sepType));
      form.append('output_format', '1');
      if (typeof recommendation.addOpt1 === 'number') {
        form.append('add_opt1', String(recommendation.addOpt1));
      }

      const createResp = await fetch(`${MVSEP_API_BASE}/separation/create`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(30_000),
      });

      const createJson = (await createResp.json()) as {
        success?: boolean;
        data?: { hash?: string; message?: string };
        message?: string;
      };

      if (!createResp.ok || !createJson?.success || !createJson?.data?.hash) {
        const msg =
          createJson?.data?.message ||
          createJson?.message ||
          `MVSEP odrzucił zadanie (${createResp.status}).`;
        res.status(502).json({ error: msg });
        return;
      }

      res.json({
        hash: createJson.data.hash,
        recommendation: {
          ...recommendation,
          outputFormat: 1,
        },
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Błąd uruchamiania separacji MVSEP.';
      console.error('MVSEP create error:', err);
      res.status(500).json({ error: msg });
    }
  });

  app.get('/api/mvsep/status', async (req, res) => {
    try {
      const hash = typeof req.query.hash === 'string' ? req.query.hash.trim() : '';
      if (!/^[a-zA-Z0-9_-]{4,128}$/.test(hash)) {
        res.status(400).json({ error: 'Nieprawidłowy identyfikator zadania MVSEP.' });
        return;
      }

      const resp = await fetch(
        `${MVSEP_API_BASE}/separation/get?hash=${encodeURIComponent(hash)}`,
        {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(12_000),
        }
      );
      const json = (await resp.json()) as {
        success?: boolean;
        data?: {
          status?: string;
          message?: string;
          finished_chunks?: number;
          all_chunks?: number;
          files?: unknown;
        };
      };

      if (!resp.ok || !json?.data) {
        res.status(502).json({ error: 'Nie udało się sprawdzić statusu na mvsep.com.' });
        return;
      }

      const status = json.data.status || 'waiting';
      const instFile =
        status === 'done' ? pickInstrumentalFileFromMvsep(json.data.files) : null;

      res.json({
        status,
        message: json.data.message,
        finishedChunks: json.data.finished_chunks,
        allChunks: json.data.all_chunks,
        instrumentalFile: instFile,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Błąd sprawdzania statusu MVSEP.';
      res.status(500).json({ error: msg });
    }
  });

  app.get('/api/mvsep/download', async (req, res) => {
    try {
      const targetUrl = typeof req.query.url === 'string' ? req.query.url : '';
      const upstream = await fetchMvsepSafeDownload(targetUrl);

      if (!upstream.ok) {
        res.status(502).json({ error: `Błąd pobierania pliku z MVSEP (${upstream.status}).` });
        return;
      }

      const contentLenHeader = Number(upstream.headers.get('content-length') || 0);
      if (contentLenHeader > MAX_MVSEP_DOWNLOAD_BYTES) {
        res.status(413).json({ error: 'Plik wynikowy z MVSEP przekracza bezpieczny limit 150 MB.' });
        return;
      }

      const rawType = (upstream.headers.get('content-type') || 'audio/wav').split(';')[0].trim().toLowerCase();
      const safeContentType = /^audio\/[a-z0-9.+-]+$/.test(rawType) ? rawType : 'application/octet-stream';

      const arrayBuf = await upstream.arrayBuffer();
      if (arrayBuf.byteLength > MAX_MVSEP_DOWNLOAD_BYTES) {
        res.status(413).json({ error: 'Plik wynikowy z MVSEP przekracza bezpieczny limit 150 MB.' });
        return;
      }

      res.setHeader('Content-Type', safeContentType);
      res.setHeader('Cache-Control', 'no-store');
      res.send(Buffer.from(arrayBuf));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Błąd pobierania pliku z MVSEP.';
      const status = msg.includes('Niedozwolony') ? 400 : 500;
      res.status(status).json({ error: msg });
    }
  });

  app.post('/api/analyze-instrumentals', async (req, res) => {
    try {
      if (!checkRateLimit('gemini_analyze', req.ip || '', 24, 10 * 60 * 1000)) {
        res.status(429).json({
          error: 'Zbyt wiele zapytań analizy AI w krótkim czasie. Odczekaj minutę i spróbuj ponownie.',
        });
        return;
      }

      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
        res.status(400).json({
          error:
            'Brak skonfigurowanego klucza GEMINI_API_KEY na serwerze. Uzupełnij go w panelu Settings > Secrets.',
        });
        return;
      }

      const body = req.body as {
        tracks?: TrackPayload[];
        referenceTrack?: ReferencePayload | null;
      };
      const tracks = body?.tracks;
      const referenceTrack = body?.referenceTrack ?? null;

      if (!Array.isArray(tracks) || tracks.length === 0) {
        res.status(400).json({ error: 'Prześlij co najmniej jedną ścieżkę audio do analizy.' });
        return;
      }

      if (tracks.length > 6) {
        res.status(400).json({ error: 'Maksymalnie 6 ścieżek w jednej sesji porównawczej.' });
        return;
      }

      for (const track of tracks) {
        if (
          typeof track?.id !== 'string' ||
          typeof track?.name !== 'string' ||
          typeof track?.wavBase64 !== 'string' ||
          track.wavBase64.length === 0 ||
          track.wavBase64.length > MAX_AI_WAV_BASE64_CHARS ||
          !track.dspSummary
        ) {
          res.status(400).json({ error: 'Nieprawidłowy lub zbyt duży ładunek danych ścieżki audio.' });
          return;
        }
      }

      if (
        referenceTrack &&
        (typeof referenceTrack.wavBase64 !== 'string' ||
          referenceTrack.wavBase64.length > MAX_AI_WAV_BASE64_CHARS)
      ) {
        res.status(400).json({ error: 'Nieprawidłowy fragment pliku referencyjnego.' });
        return;
      }

      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });

      const contentBlocks: Array<
        | { type: 'text'; text: string }
        | { type: 'audio'; mime_type: string; data: string }
      > = [
        {
          type: 'text',
          text:
            'Poniżej znajduje się kilka wersji odseparowanego instrumentalu tego samego utworu' +
            (referenceTrack ? ' oraz ORYGINAŁ REFERENCYJNY z wokalem prowadzącym.' : '.') +
            '\nTwoim zadaniem jest wybór najlepszego podkładu wyłącznie pod kątem WYSTĘPÓW NA ŻYWO, ŚPIEWANIA NA ŻYWO i KARAOKE.\n' +
            'Odsłuchaj uważnie każdy fragment audio i połącz wrażenia słuchowe z pomiarami DSP:\n' +
            '1) Czystość od wokalu, brak pogłosu wokalnego i przestrzeń pod mikrofon (vocalBleedScore 1-10): Czy względem oryginału słychać resztki głosu, ogony pogłosu, sybilanty?\n' +
            '2) Bezpieczeństwo na nagłośnieniu scenicznym PA (separationArtifactsScore 1-10): Czy występują metaliczne artefakty w górze, przekroczenia True Peak (dBTP) lub zanik/odwrócenie fazy basu w mono?\n' +
            '3) Puls rytmiczny i głośność LUFS dla śpiewającego (instrumentClarityScore 1-10): Czy stopa, werbel, bas i akordy wyraźnie prowadzą wokalistę?\n' +
            '4) Wskaż jednoznacznie, która wersja najlepiej sprawdzi się na scenie / podczas śpiewania na żywo / w karaoke.',
        },
      ];

      if (referenceTrack && referenceTrack.wavBase64) {
        contentBlocks.push({
          type: 'text',
          text:
            `\n=== ORYGINAŁ REFERENCYJNY (z wokalem): "${referenceTrack.name}" ` +
            `(fragment ${referenceTrack.excerptStartSec}s–${referenceTrack.excerptEndSec}s | ` +
            `${referenceTrack.bpm} BPM | ${referenceTrack.musicalKey} / ${referenceTrack.camelotKey}) ===`,
        });
        contentBlocks.push({
          type: 'audio',
          mime_type: 'audio/wav',
          data: referenceTrack.wavBase64,
        });
      }

      for (const track of tracks) {
        const d = track.dspSummary;
        const refTxt = d.referenceComparison
          ? `, TłumienieWokaluVsOryg=${d.referenceComparison.vocalAttenuationDb}dB, ` +
            `IndeksWyciekuVsOryg=${d.referenceComparison.vocalBleedIndex}/100, ` +
            `ZachowanieInstrumentów=${d.referenceComparison.instrumentalRetentionPct}%`
          : '';
        const lufsTxt =
          typeof d.integratedLufs === 'number' ? `, LUFS=${d.integratedLufs}` : '';
        const tpTxt =
          typeof d.truePeakDb === 'number'
            ? `, TruePeak=${d.truePeakDb}dBTP (overs=${d.truePeakOvers ?? 0})`
            : '';
        const revTxt =
          typeof d.vocalReverbTailIndex === 'number'
            ? `, PogłosWokalny=${d.vocalReverbTailIndex}/100`
            : '';

        contentBlocks.push({
          type: 'text',
          text:
            `\n--- INSTRUMENTAL ID="${track.id}" | NAZWA="${track.name}" ` +
            `(fragment ${track.excerptStartSec}s–${track.excerptEndSec}s) ---\n` +
            `Pomiary DSP (Scena/Karaoke): BPM=${d.bpm}, Tonacja=${d.musicalKey} (${d.camelotKey}), ` +
            `sampleRate=${d.sampleRate}Hz, kanały=${d.channels}${lufsTxt}${tpTxt}, ` +
            `RMS=${d.integratedRmsDb}dBFS, CrestFactor=${d.crestFactorDb}dB, ` +
            `PulsTransjentów=${d.transientPunchDb}dB, Pasmo=${d.effectiveBandwidthHz}Hz, ` +
            `ŚrodekCentralnyWokalu(0.8-3.5kHz)=${d.centerVocalBandPct}%${revTxt}, ` +
            `KorelacjaBasuMono=${d.lowEndMonoCorrelation}, StrataMono=${d.monoLossDb}dB, ` +
            `IndeksArtefaktówHF=${d.hfArtifactIndex}/100, PrzesterowanePróbki=${d.clippedSamples}, ` +
            `OcenaScenicznaDSP=${d.technicalScore}/100${refTxt}.`,
        });
        contentBlocks.push({
          type: 'audio',
          mime_type: 'audio/wav',
          data: track.wavBase64,
        });
      }

      const interaction = await ai.interactions.create({
        model: 'gemini-4-hydrogen',
        system_instruction:
          'Jesteś doświadczonym realizatorem dźwięku live (FOH / odsłuchy sceniczne) oraz producentem profesjonalnych podkładów karaoke. ' +
          'Oceniasz odseparowane instrumentale wyłącznie pod kątem śpiewania na żywo, występów scenicznych i karaoke. ' +
          'Odpowiadaj wyłącznie po polsku, konkretnie i bez lania wody. ' +
          'Oceny vocalBleedScore, separationArtifactsScore oraz instrumentClarityScore podaj w skali 1–10 (10 = ideał sceniczny). ' +
          'W overallPerceptualScore podaj ocenę przydatności w skali 1–100. ' +
          'Używaj dokładnych trackId przekazanych w zapytaniu.',
        input: contentBlocks,
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: REPORT_SCHEMA,
        },
        store: false,
      });

      const raw = interaction.output_text?.trim();
      if (!raw) {
        res.status(502).json({ error: 'Model nie zwrócił odpowiedzi tekstowej.' });
        return;
      }

      const parsed = JSON.parse(stripJsonFences(raw)) as {
        winnerTrackId?: string;
        winnerTrackName?: string;
        ranking?: string[];
        tracks?: Array<{ trackId?: string; trackName?: string }>;
      };

      // Verify and normalize winnerTrackId / ranking against actual input track IDs
      const validIds = new Set(tracks.map((t) => t.id));
      if (!parsed.winnerTrackId || !validIds.has(parsed.winnerTrackId)) {
        const byName = tracks.find((t) => t.name === parsed.winnerTrackName);
        parsed.winnerTrackId = byName?.id ?? tracks[0].id;
        parsed.winnerTrackName = byName?.name ?? tracks[0].name;
      }
      if (Array.isArray(parsed.ranking)) {
        const filtered = parsed.ranking.filter((id) => validIds.has(id));
        const missing = tracks.map((t) => t.id).filter((id) => !filtered.includes(id));
        parsed.ranking = [...filtered, ...missing];
      } else {
        parsed.ranking = tracks.map((t) => t.id);
      }

      res.json(parsed);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Nieznany błąd podczas analizy AI.';
      console.error('Gemini audio analysis error:', err);
      res.status(500).json({ error: message });
    }
  });

  app.use('/api', (err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!err) {
      next();
      return;
    }
    const status =
      typeof (err as { status?: number })?.status === 'number'
        ? (err as { status: number }).status
        : 400;
    const message =
      err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE'
        ? 'Przesłany plik przekracza maksymalny rozmiar 120 MB.'
        : err instanceof Error
          ? err.message
          : 'Błąd przetwarzania żądania.';
    res.status(status).json({ error: message });
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const port = Number(process.env.PORT || 3000);
  app.listen(port, '0.0.0.0', () => {
    console.log(`StemLab server listening on http://0.0.0.0:${port}`);
  });
}

startServer();
