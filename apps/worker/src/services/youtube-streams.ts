import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Innertube, UniversalCache } from 'youtubei.js';
import {
  ALLOWED_BITRATES,
  validateExternalTrackMatch,
  type AvailableFormatOption,
  type BitrateKbps,
  type ExternalMatchCandidate,
} from '@musicflow/shared';
import type { WorkerConfig } from '../config.js';
import { log } from '../logger.js';
import type { DiagnosticsService } from './diagnostics.js';
import { muxToMp4 } from './ffmpeg.js';

const IOS_USER_AGENT =
  'com.google.ios.youtube/19.29.1 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)';
const ANDROID_USER_AGENT =
  'com.google.android.youtube/19.29.37 (Linux; U; Android 14; en_US) gzip';

const VIDEO_CACHE_TTL_MS = 5 * 60 * 1000;
const PLAYLIST_CACHE_TTL_MS = 5 * 60 * 1000;
const MATCH_CACHE_TTL_MS = 15 * 60 * 1000;

export class MediaHttpError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly transient: boolean,
    message: string,
  ) {
    super(message);
    this.name = 'MediaHttpError';
  }
}

export interface YouTubeStreamMetadata {
  videoId: string;
  title: string;
  author: string;
  durationSeconds?: number;
  coverUrl?: string;
  isCreativeCommons: boolean;
  licenseNote: string;
  playable: boolean;
  unavailableReason?: string;
  availableFormats: AvailableFormatOption[];
}

export interface YouTubePlaylistEntry {
  videoId: string;
  title: string;
  author: string;
  durationSeconds?: number;
  coverUrl?: string;
}

export interface YouTubePlaylistResult {
  title: string;
  author?: string;
  coverUrl?: string;
  items: YouTubePlaylistEntry[];
}

interface YtDlpCommandSpec {
  cmd: string;
  baseArgs: string[];
  version: string;
  denoAvailable: boolean;
}

interface YtDlpRawFormat {
  format_id?: string;
  ext?: string;
  vcodec?: string;
  acodec?: string;
  height?: number;
  fps?: number;
  abr?: number;
  tbr?: number;
  filesize?: number;
  filesize_approx?: number;
}

interface YtDlpRawInfo {
  id?: string;
  title?: string;
  uploader?: string;
  channel?: string;
  duration?: number;
  thumbnail?: string;
  license?: string;
  is_live?: boolean;
  formats?: YtDlpRawFormat[];
}

interface NormalizedVideoCandidate {
  height: number;
  fps?: number;
  sizeBytes?: number;
  isAvc: boolean;
  isMp4: boolean;
}

interface YtDlpStrategy {
  name: string;
  extractorArgs?: string;
  remoteComponents?: boolean;
  formatSelector: string;
}

/**
 * Bounded LRU + TTL cache to prevent unbounded memory growth while keeping
 * metadata, playlists and Spotify->YouTube matches fast across /analyze and /jobs.
 */
export class BoundedTtlCache<K, V> {
  private readonly store = new Map<K, { value: V; cachedAtMs: number }>();

  constructor(
    private readonly maxEntries: number,
    private readonly ttlMs: number,
  ) {}

  get(key: K): V | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (Date.now() - entry.cachedAtMs > this.ttlMs) {
      this.store.delete(key);
      return undefined;
    }
    // Refresh LRU position
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  set(key: K, value: V): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    }
    while (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      this.store.delete(oldestKey);
    }
    this.store.set(key, { value, cachedAtMs: Date.now() });
  }

  clear(): void {
    this.store.clear();
  }
}

function parseClockDuration(text?: string): number | undefined {
  if (!text) return undefined;
  const parts = text.trim().split(':').map((p) => Number.parseInt(p, 10));
  if (parts.some((n) => Number.isNaN(n) || n < 0)) return undefined;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return undefined;
}

function normalizeHeightLabel(height?: number): { key: string; label: string; order: number } | null {
  if (typeof height !== 'number' || !Number.isFinite(height) || height < 144) return null;
  const standardHeights = [144, 240, 360, 480, 720, 1080, 1440, 2160];
  let nearest = height;
  for (const h of standardHeights) {
    if (Math.abs(height - h) <= 20) {
      nearest = h;
      break;
    }
  }
  const label = nearest >= 2160 ? '4K (2160p)' : `${nearest}p`;
  return { key: `${nearest}p`, label, order: nearest };
}

function parseTotalFromContentRange(header: string | null): number | undefined {
  if (!header) return undefined;
  const match = /\/(\d+)$/.exec(header.trim());
  if (!match) return undefined;
  const total = Number.parseInt(match[1], 10);
  return Number.isFinite(total) && total > 0 ? total : undefined;
}

function computeBackoffWithJitter(attempt: number, baseMs = 600): number {
  const exp = baseMs * Math.pow(2, attempt);
  const jitter = Math.floor(Math.random() * 400);
  return Math.min(8000, exp + jitter);
}

async function execProbeCmd(
  cmd: string,
  args: string[],
  timeoutMs = 5000,
): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    const proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let stdout = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      resolve({ ok: false, stdout: '' });
    }, timeoutMs);
    proc.stdout.on('data', (d: Buffer) => {
      stdout += d.toString('utf8');
    });
    proc.on('error', () => {
      clearTimeout(timer);
      resolve({ ok: false, stdout: '' });
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, stdout: stdout.trim() });
    });
  });
}

function buildAvailableFormats(params: {
  durationSeconds?: number;
  hasAudio: boolean;
  bestAudioKbps?: number;
  bestAudioBytes?: number;
  audioItag?: number;
  videoCandidates: NormalizedVideoCandidate[];
  maxUploadBytes: number;
}): AvailableFormatOption[] {
  const formats: AvailableFormatOption[] = [];
  const {
    durationSeconds,
    hasAudio,
    bestAudioKbps,
    bestAudioBytes,
    audioItag,
    videoCandidates,
    maxUploadBytes,
  } = params;

  if (hasAudio) {
    if (!bestAudioBytes || bestAudioBytes <= maxUploadBytes) {
      for (const kbps of ALLOWED_BITRATES) {
        if (kbps === 256) continue;
        const estBytes =
          durationSeconds && durationSeconds > 0
            ? Math.round((durationSeconds * kbps * 1000) / 8)
            : bestAudioBytes;
        formats.push({
          id: `mp3-${kbps}`,
          format: 'mp3',
          qualityLabel: `${kbps} kbps`,
          bitrateKbps: kbps as BitrateKbps,
          containerLabel: 'MP3',
          estimatedSizeBytes: estBytes,
          audioItag,
          requiresTranscode: true,
          verifiedAvailable: true,
          note:
            bestAudioKbps && kbps > bestAudioKbps
              ? `Áudio original ~${bestAudioKbps} kbps`
              : undefined,
        });
      }
    }
  }

  const byRes = new Map<
    string,
    { order: number; label: string; fps?: number; sizeBytes?: number; isAvc: boolean; isMp4: boolean }
  >();

  for (const v of videoCandidates) {
    const resInfo = normalizeHeightLabel(v.height);
    if (!resInfo || resInfo.order < 240) continue;

    const score = (v.isAvc ? 100 : v.isMp4 ? 50 : 10) + ((v.fps ?? 30) >= 60 ? 5 : 0);
    const prev = byRes.get(resInfo.key);
    const prevScore = prev
      ? (prev.isAvc ? 100 : prev.isMp4 ? 50 : 10) + ((prev.fps ?? 30) >= 60 ? 5 : 0)
      : -1;

    if (!prev || score > prevScore) {
      byRes.set(resInfo.key, {
        order: resInfo.order,
        label: resInfo.label,
        fps: v.fps,
        sizeBytes: v.sizeBytes,
        isAvc: v.isAvc,
        isMp4: v.isMp4,
      });
    }
  }

  const audioSize = bestAudioBytes ?? 0;
  for (const [key, v] of Array.from(byRes.entries()).sort((a, b) => a[1].order - b[1].order)) {
    const estSize = v.sizeBytes ? v.sizeBytes + audioSize : undefined;
    if (estSize && estSize > maxUploadBytes * 2) continue;

    formats.push({
      id: `mp4-${key}`,
      format: 'mp4',
      qualityLabel: v.fps && v.fps >= 60 ? `${v.label} 60fps` : v.label,
      resolution: key,
      fps: v.fps,
      containerLabel: 'MP4',
      estimatedSizeBytes: estSize,
      requiresTranscode: !v.isAvc,
      verifiedAvailable: true,
    });
  }

  return formats;
}

function parsePlaylistRawItem(rawItem: unknown): YouTubePlaylistEntry | null {
  const anyItem = rawItem as {
    id?: string;
    content_id?: string;
    title?: { toString(): string; text?: string };
    author?: { name?: string };
    duration?: { seconds?: number; text?: string };
    thumbnails?: Array<{ url: string }>;
    content_image?: {
      image?: Array<{ url: string }>;
      overlays?: Array<{ badges?: Array<{ text?: string }> }>;
    };
    metadata?: {
      title?: { text?: string; toString(): string };
      metadata?: {
        metadata_rows?: Array<{
          metadata_parts?: Array<{ text?: { text?: string } }>;
        }>;
      };
    };
  };

  const videoId = anyItem.content_id || anyItem.id;
  if (!videoId) return null;

  const title =
    anyItem.metadata?.title?.text ||
    anyItem.title?.text ||
    anyItem.title?.toString() ||
    'Vídeo sem título';

  const author =
    anyItem.metadata?.metadata?.metadata_rows?.[0]?.metadata_parts?.[0]?.text?.text ||
    anyItem.author?.name ||
    'Canal do YouTube';

  const durationText =
    anyItem.content_image?.overlays?.[0]?.badges?.[0]?.text || anyItem.duration?.text;
  const durationSeconds = anyItem.duration?.seconds ?? parseClockDuration(durationText);

  const coverUrl =
    anyItem.content_image?.image?.[0]?.url ||
    anyItem.thumbnails?.[0]?.url ||
    `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

  return { videoId, title, author, durationSeconds, coverUrl };
}

function stderrNeedsRemoteEjs(stderr: string): boolean {
  const lower = stderr.toLowerCase();
  return (
    lower.includes('remote component') ||
    lower.includes('challenge solver') ||
    lower.includes('n challenge solving failed') ||
    lower.includes('signature solving failed')
  );
}

export function classifyYtDlpError(stderr: string): MediaHttpError {
  const lower = stderr.toLowerCase();
  if (lower.includes('file is larger than') || lower.includes('max-filesize')) {
    return new MediaHttpError(
      413,
      false,
      'O arquivo selecionado excede o limite de tamanho permitido pelo servidor.',
    );
  }
  if (lower.includes('http error 429') || lower.includes('too many requests')) {
    return new MediaHttpError(
      429,
      true,
      'Limite temporário de requisições do YouTube atingido (HTTP 429). Tente novamente em alguns instantes.',
    );
  }
  if (lower.includes('age-restricted') || lower.includes('confirm your age')) {
    return new MediaHttpError(
      403,
      false,
      'Este vídeo possui restrição de idade no YouTube e exige uma conta autenticada.',
    );
  }
  if (
    lower.includes('sign in to confirm') ||
    lower.includes('login_required') ||
    lower.includes('not a bot') ||
    lower.includes('use --cookies')
  ) {
    return new MediaHttpError(
      403,
      false,
      'O YouTube solicitou verificação ou cookies para este vídeo. Tente novamente mais tarde ou use outro link.',
    );
  }
  if (lower.includes('private video')) {
    return new MediaHttpError(404, false, 'Este vídeo é privado no YouTube e não pode ser baixado.');
  }
  if (
    lower.includes('video unavailable') ||
    lower.includes('has been removed') ||
    lower.includes('this video is not available') ||
    lower.includes('members-only')
  ) {
    return new MediaHttpError(
      404,
      false,
      'Vídeo indisponível, privado, removido ou restrito a membros no YouTube.',
    );
  }
  if (lower.includes('http error 403') || lower.includes('403 forbidden')) {
    return new MediaHttpError(
      403,
      false,
      'Acesso bloqueado pelo servidor de mídia do YouTube (HTTP 403). O conteúdo pode ter restrição de download.',
    );
  }
  if (lower.includes('http error 401')) {
    return new MediaHttpError(
      401,
      false,
      'Autenticação exigida pelo servidor de mídia do YouTube (HTTP 401).',
    );
  }
  if (lower.includes('requested format is not available')) {
    return new MediaHttpError(
      404,
      false,
      'Nenhum formato compatível está disponível para este vídeo no momento.',
    );
  }
  return new MediaHttpError(
    502,
    true,
    'Não foi possível extrair ou baixar a mídia do YouTube no momento.',
  );
}

export class YouTubeStreamService {
  private clientPromise: Promise<Innertube> | null = null;
  private ytDlpPromise: Promise<YtDlpCommandSpec | null> | null = null;
  private cachedYtDlpStatus: { available: boolean; version?: string } = { available: false };

  private readonly videoCache: BoundedTtlCache<string, YouTubeStreamMetadata>;
  private readonly playlistCache: BoundedTtlCache<string, YouTubePlaylistResult>;
  private readonly matchCache: BoundedTtlCache<string, string>;

  private readonly inFlightVideos = new Map<string, Promise<YouTubeStreamMetadata>>();
  private readonly inFlightPlaylists = new Map<string, Promise<YouTubePlaylistResult>>();
  private readonly inFlightMatches = new Map<string, Promise<string>>();

  constructor(
    private readonly config: WorkerConfig,
    private readonly diagnostics?: DiagnosticsService,
  ) {
    const maxEntries = Math.max(10, config.maxMetadataCacheEntries);
    this.videoCache = new BoundedTtlCache(maxEntries, VIDEO_CACHE_TTL_MS);
    this.playlistCache = new BoundedTtlCache(Math.max(10, Math.floor(maxEntries / 2)), PLAYLIST_CACHE_TTL_MS);
    this.matchCache = new BoundedTtlCache(maxEntries * 4, MATCH_CACHE_TTL_MS);
    void this.resolveYtDlp();
  }

  getExtractorStatus(): { ytDlpAvailable: boolean; ytDlpVersion?: string } {
    return {
      ytDlpAvailable: this.cachedYtDlpStatus.available,
      ytDlpVersion: this.cachedYtDlpStatus.version,
    };
  }

  private resolveYtDlp(): Promise<YtDlpCommandSpec | null> {
    if (!this.ytDlpPromise) {
      this.ytDlpPromise = (async () => {
        const candidates: Array<{ cmd: string; baseArgs: string[] }> = [];
        if (this.config.ytDlpPath) {
          candidates.push({ cmd: this.config.ytDlpPath, baseArgs: [] });
        }
        candidates.push(
          { cmd: 'yt-dlp', baseArgs: [] },
          { cmd: 'python', baseArgs: ['-m', 'yt_dlp'] },
          { cmd: 'python3', baseArgs: ['-m', 'yt_dlp'] },
        );

        const denoProbePromise = execProbeCmd('deno', ['--version'], 2500);

        for (const c of candidates) {
          const probe = await execProbeCmd(c.cmd, [...c.baseArgs, '--version']);
          if (probe.ok && probe.stdout) {
            const denoProbe = await denoProbePromise;
            const version = probe.stdout.split(/\r?\n/)[0];
            this.cachedYtDlpStatus = { available: true, version };
            log('info', 'yt-dlp detectado para extração YouTube', {
              cmd: c.cmd,
              version,
              denoAvailable: denoProbe.ok,
            });
            return { ...c, version, denoAvailable: denoProbe.ok };
          }
        }
        this.cachedYtDlpStatus = { available: false };
        return null;
      })();
    }
    return this.ytDlpPromise;
  }

  private buildJsRuntimeArgs(ytdlp: YtDlpCommandSpec, remoteComponents = false): string[] {
    const args: string[] = [];
    if (ytdlp.denoAvailable) {
      args.push('--js-runtimes', 'deno');
    }
    args.push('--js-runtimes', `node:${process.execPath}`);
    if (remoteComponents) {
      args.push('--remote-components', 'ejs:github');
    }
    return args;
  }

  private getClient(): Promise<Innertube> {
    if (!this.clientPromise) {
      this.clientPromise = Innertube.create({
        cache: new UniversalCache(false),
        generate_session_locally: true,
      }).catch((err) => {
        this.clientPromise = null;
        throw err;
      });
    }
    return this.clientPromise;
  }

  private async probeStreamUrl(
    url: string,
    contentLength?: number,
    userAgent = IOS_USER_AGENT,
  ): Promise<{ ok: boolean; status: number }> {
    const runProbe = async (rangeHeader: string) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8_000);
      try {
        const res = await fetch(url, {
          headers: {
            Range: rangeHeader,
            'User-Agent': userAgent,
          },
          signal: controller.signal,
        });
        res.body?.cancel().catch(() => {});
        return { ok: res.status === 206 || res.status === 200, status: res.status };
      } catch {
        return { ok: false, status: 503 };
      } finally {
        clearTimeout(timer);
      }
    };

    const headProbe = await runProbe('bytes=0-0');
    if (!headProbe.ok) return headProbe;

    if (contentLength && contentLength > 1048576) {
      const tailProbe = await runProbe('bytes=1048576-1048576');
      if (!tailProbe.ok) return tailProbe;
    }

    return headProbe;
  }

  private classifyHttpError(status: number, context: string): MediaHttpError {
    if (status === 401) {
      return new MediaHttpError(
        401,
        false,
        `Autenticação exigida pelo servidor de mídia (HTTP 401) em ${context}.`,
      );
    }
    if (status === 403) {
      return new MediaHttpError(
        403,
        false,
        `Acesso bloqueado pelo servidor de mídia (HTTP 403) em ${context}. O conteúdo pode exigir autenticação ou ter restrição de download.`,
      );
    }
    if (status === 404 || status === 410) {
      return new MediaHttpError(
        status,
        false,
        `Mídia não encontrada ou URL expirada (HTTP ${status}) em ${context}.`,
      );
    }
    if (status === 429) {
      return new MediaHttpError(
        429,
        true,
        `Limite de requisições do servidor de mídia atingido (HTTP 429).`,
      );
    }
    if (status >= 500) {
      return new MediaHttpError(
        status,
        true,
        `Erro temporário no servidor de mídia (HTTP ${status}).`,
      );
    }
    return new MediaHttpError(status, false, `Servidor de mídia retornou HTTP ${status}.`);
  }

  async inspectVideo(videoId: string): Promise<YouTubeStreamMetadata> {
    const cached = this.videoCache.get(videoId);
    if (cached) return cached;

    const existing = this.inFlightVideos.get(videoId);
    if (existing) return existing;

    const promise = this.inspectVideoUncached(videoId).finally(() => {
      this.inFlightVideos.delete(videoId);
    });
    this.inFlightVideos.set(videoId, promise);
    return promise;
  }

  private async inspectVideoUncached(videoId: string): Promise<YouTubeStreamMetadata> {
    const started = Date.now();
    const ytdlp = await this.resolveYtDlp();

    if (ytdlp) {
      try {
        const fastMeta = await this.inspectVideoFastViaInnertube(videoId, false);
        if (fastMeta) {
          this.diagnostics?.recordLatency('youtube', Date.now() - started);
          if (fastMeta.playable) this.videoCache.set(videoId, fastMeta);
          return fastMeta;
        }
      } catch {
        // Fall through to yt-dlp JSON inspection
      }

      const ytDlpMeta = await this.inspectVideoViaYtDlp(ytdlp, videoId);
      if (ytDlpMeta.playable || ytDlpMeta.licenseNote === 'Ao vivo' || ytDlpMeta.unavailableReason?.includes('limite')) {
        this.diagnostics?.recordLatency('youtube', Date.now() - started);
        if (ytDlpMeta.playable) this.videoCache.set(videoId, ytDlpMeta);
        return ytDlpMeta;
      }

      // Cross-fallback to Innertube with real stream probe before declaring unplayable
      try {
        const fallbackMeta = await this.inspectVideoFastViaInnertube(videoId, true);
        if (fallbackMeta?.playable) {
          this.diagnostics?.recordLatency('youtube', Date.now() - started);
          this.videoCache.set(videoId, fallbackMeta);
          return fallbackMeta;
        }
      } catch {
        // Keep yt-dlp's clear error reason
      }

      this.diagnostics?.recordLatency('youtube', Date.now() - started);
      return ytDlpMeta;
    }

    const fallbackMeta = await this.inspectVideoFastViaInnertube(videoId, true);
    this.diagnostics?.recordLatency('youtube', Date.now() - started);
    if (fallbackMeta) {
      if (fallbackMeta.playable) this.videoCache.set(videoId, fallbackMeta);
      return fallbackMeta;
    }

    return {
      videoId,
      title: 'Vídeo indisponível',
      author: 'YouTube',
      coverUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      isCreativeCommons: false,
      licenseNote: 'Indisponível',
      playable: false,
      unavailableReason: 'Não foi possível obter os formatos deste vídeo no momento.',
      availableFormats: [],
    };
  }

  private async inspectVideoFastViaInnertube(
    videoId: string,
    verifyStreamUrl: boolean,
  ): Promise<YouTubeStreamMetadata | null> {
    const yt = await this.getClient();
    const clients: Array<{ name: 'IOS' | 'ANDROID'; userAgent: string }> = [
      { name: 'IOS', userAgent: IOS_USER_AGENT },
      { name: 'ANDROID', userAgent: ANDROID_USER_AGENT },
    ];

    let lastStatus = 0;
    let lastTitle = 'Vídeo do YouTube';
    let lastAuthor = 'Canal do YouTube';
    let lastDuration: number | undefined;
    let lastCover = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
    let lastReason: string | undefined;

    for (const c of clients) {
      let info;
      try {
        info = await yt.getBasicInfo(videoId, { client: c.name });
      } catch {
        continue;
      }

      const basic = info.basic_info;
      const playStatus = info.playability_status?.status;
      const title = basic.title || lastTitle;
      const author = basic.author || lastAuthor;
      const durationSeconds =
        typeof basic.duration === 'number' && basic.duration > 0 ? basic.duration : lastDuration;
      const thumbs = basic.thumbnail ?? [];
      const coverUrl =
        thumbs.find((t) => (t.width ?? 0) >= 720)?.url || thumbs[0]?.url || lastCover;

      lastTitle = title;
      lastAuthor = author;
      lastDuration = durationSeconds;
      lastCover = coverUrl;

      if (basic.is_live) {
        return {
          videoId,
          title,
          author,
          durationSeconds,
          coverUrl,
          isCreativeCommons: false,
          licenseNote: 'Ao vivo',
          playable: false,
          unavailableReason: 'Transmissões ao vivo não são suportadas para download.',
          availableFormats: [],
        };
      }

      if (playStatus && playStatus !== 'OK') {
        lastReason = info.playability_status?.reason;
        continue;
      }

      if (durationSeconds && durationSeconds > this.config.maxDurationSeconds) {
        return {
          videoId,
          title,
          author,
          durationSeconds,
          coverUrl,
          isCreativeCommons: false,
          licenseNote: 'Licença padrão YouTube',
          playable: false,
          unavailableReason: `Duração (${Math.round(durationSeconds / 60)} min) excede o limite configurado.`,
          availableFormats: [],
        };
      }

      const adaptive = info.streaming_data?.adaptive_formats ?? [];
      if (adaptive.length === 0) continue;

      const audioStreams = adaptive
        .filter((f) => f.has_audio && !f.has_video)
        .sort((a, b) => {
          const aMp4 = (a.mime_type ?? '').includes('audio/mp4') ? 1 : 0;
          const bMp4 = (b.mime_type ?? '').includes('audio/mp4') ? 1 : 0;
          if (aMp4 !== bMp4) return bMp4 - aMp4;
          return (b.bitrate ?? 0) - (a.bitrate ?? 0);
        });

      let bestAudio = audioStreams[0];
      if (verifyStreamUrl) {
        bestAudio = undefined as unknown as (typeof audioStreams)[number];
        for (const candidate of audioStreams.slice(0, 3)) {
          try {
            const streamUrl = await candidate.decipher(yt.session.player);
            const probe = await this.probeStreamUrl(streamUrl, candidate.content_length, c.userAgent);
            lastStatus = probe.status;
            if (probe.ok) {
              bestAudio = candidate;
              break;
            }
          } catch {
            // Try next candidate
          }
        }
        if (!bestAudio) continue;
      }

      const videoCandidates: NormalizedVideoCandidate[] = [];
      for (const v of adaptive) {
        if (!v.has_video) continue;
        const m = /^(\d{3,4})p/i.exec(v.quality_label || '');
        const height = m ? Number.parseInt(m[1], 10) : v.height;
        if (!height) continue;
        const mime = (v.mime_type ?? '').toLowerCase();
        videoCandidates.push({
          height,
          fps: v.fps,
          sizeBytes: v.content_length,
          isAvc: mime.includes('avc1'),
          isMp4: mime.includes('video/mp4'),
        });
      }

      const formats = buildAvailableFormats({
        durationSeconds,
        hasAudio: Boolean(bestAudio),
        bestAudioKbps: bestAudio?.bitrate ? Math.round(bestAudio.bitrate / 1000) : undefined,
        bestAudioBytes: bestAudio?.content_length,
        audioItag: verifyStreamUrl ? bestAudio?.itag : undefined,
        videoCandidates,
        maxUploadBytes: this.config.maxUploadBytes,
      });

      if (formats.length === 0) continue;

      return {
        videoId,
        title,
        author,
        durationSeconds,
        coverUrl,
        isCreativeCommons: false,
        licenseNote: 'YouTube',
        playable: true,
        availableFormats: formats,
      };
    }

    if (verifyStreamUrl) {
      const err = this.classifyHttpError(lastStatus || 403, `fallback (${videoId})`);
      this.diagnostics?.recordHttpError({
        source: 'youtube',
        statusCode: err.statusCode,
        message: err.message,
      });
      return {
        videoId,
        title: lastTitle,
        author: lastAuthor,
        durationSeconds: lastDuration,
        coverUrl: lastCover,
        isCreativeCommons: false,
        licenseNote: 'Licença padrão YouTube',
        playable: false,
        unavailableReason: lastReason || err.message,
        availableFormats: [],
      };
    }

    return null;
  }

  private async runYtDlpJson(
    ytdlp: YtDlpCommandSpec,
    videoUrl: string,
    options: { extractorArgs?: string; remoteComponents?: boolean } = {},
  ): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    const args = [
      ...ytdlp.baseArgs,
      ...this.buildJsRuntimeArgs(ytdlp, options.remoteComponents),
      ...(options.extractorArgs ? ['--extractor-args', options.extractorArgs] : []),
      '--skip-download',
      '--no-check-formats',
      '--no-playlist',
      '--dump-single-json',
      videoUrl,
    ];

    return new Promise((resolve, reject) => {
      const proc = spawn(ytdlp.cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let out = '';
      let err = '';
      const timer = setTimeout(() => {
        proc.kill('SIGKILL');
        reject(new Error('Tempo limite excedido ao consultar formatos do vídeo.'));
      }, 30_000);
      proc.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
      proc.stderr.on('data', (d: Buffer) => (err += d.toString('utf8')));
      proc.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      proc.on('close', (code) => {
        clearTimeout(timer);
        resolve({ ok: code === 0 && Boolean(out.trim()), stdout: out, stderr: err });
      });
    });
  }

  private async inspectVideoViaYtDlp(
    ytdlp: YtDlpCommandSpec,
    videoId: string,
  ): Promise<YouTubeStreamMetadata> {
    const url = `https://www.youtube.com/watch?v=${videoId}`;

    let result = await this.runYtDlpJson(ytdlp, url);
    if (!result.ok && stderrNeedsRemoteEjs(result.stderr)) {
      result = await this.runYtDlpJson(ytdlp, url, { remoteComponents: true });
    }
    if (!result.ok) {
      const visionRes = await this.runYtDlpJson(ytdlp, url, {
        extractorArgs: 'youtube:player_client=visionos',
        remoteComponents: stderrNeedsRemoteEjs(result.stderr),
      });
      if (visionRes.ok) result = visionRes;
    }

    if (!result.ok) {
      const classified = classifyYtDlpError(result.stderr);
      log('warn', 'Falha na inspeção via yt-dlp', {
        videoId,
        statusCode: classified.statusCode,
        stderrTail: result.stderr.trim().slice(-300),
      });
      this.diagnostics?.recordHttpError({
        source: 'youtube',
        statusCode: classified.statusCode,
        message: classified.message,
      });
      return {
        videoId,
        title: 'Vídeo indisponível',
        author: 'YouTube',
        coverUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
        isCreativeCommons: false,
        licenseNote: 'Indisponível',
        playable: false,
        unavailableReason: classified.message,
        availableFormats: [],
      };
    }

    const info = JSON.parse(result.stdout) as YtDlpRawInfo;
    const title = info.title || 'Vídeo do YouTube';
    const author = info.uploader || info.channel || 'Canal do YouTube';
    const durationSeconds =
      typeof info.duration === 'number' && info.duration > 0 ? Math.round(info.duration) : undefined;
    const coverUrl = info.thumbnail || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
    const licenseRaw = info.license || '';
    const isCreativeCommons = licenseRaw.toLowerCase().includes('creative commons');
    const licenseNote = isCreativeCommons
      ? 'Creative Commons (reutilização permitida)'
      : licenseRaw || 'Licença padrão YouTube';

    if (info.is_live) {
      return {
        videoId,
        title,
        author,
        durationSeconds,
        coverUrl,
        isCreativeCommons,
        licenseNote,
        playable: false,
        unavailableReason: 'Transmissões ao vivo não são suportadas para download.',
        availableFormats: [],
      };
    }

    if (durationSeconds && durationSeconds > this.config.maxDurationSeconds) {
      return {
        videoId,
        title,
        author,
        durationSeconds,
        coverUrl,
        isCreativeCommons,
        licenseNote,
        playable: false,
        unavailableReason: `Duração (${Math.round(durationSeconds / 60)} min) excede o limite de ${Math.round(
          this.config.maxDurationSeconds / 60,
        )} min.`,
        availableFormats: [],
      };
    }

    const rawFormats = info.formats ?? [];
    const audioFormats = rawFormats
      .filter((f) => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none'))
      .sort((a, b) => {
        const aM4a = a.ext === 'm4a' ? 1 : 0;
        const bM4a = b.ext === 'm4a' ? 1 : 0;
        if (aM4a !== bM4a) return bM4a - aM4a;
        return (b.abr ?? b.tbr ?? 0) - (a.abr ?? a.tbr ?? 0);
      });

    const bestAudio = audioFormats[0];
    const videoCandidates: NormalizedVideoCandidate[] = [];
    for (const f of rawFormats) {
      if (!f.vcodec || f.vcodec === 'none' || !f.height) continue;
      videoCandidates.push({
        height: f.height,
        fps: f.fps,
        sizeBytes: f.filesize ?? f.filesize_approx,
        isAvc: f.vcodec.startsWith('avc1'),
        isMp4: f.ext === 'mp4',
      });
    }

    const formats = buildAvailableFormats({
      durationSeconds,
      hasAudio: Boolean(bestAudio),
      bestAudioKbps: bestAudio?.abr ? Math.round(bestAudio.abr) : undefined,
      bestAudioBytes: bestAudio ? (bestAudio.filesize ?? bestAudio.filesize_approx) : undefined,
      videoCandidates,
      maxUploadBytes: this.config.maxUploadBytes,
    });

    if (formats.length === 0) {
      return {
        videoId,
        title,
        author,
        durationSeconds,
        coverUrl,
        isCreativeCommons,
        licenseNote,
        playable: false,
        unavailableReason: 'Nenhum formato compatível dentro dos limites de tamanho.',
        availableFormats: [],
      };
    }

    return {
      videoId,
      title,
      author,
      durationSeconds,
      coverUrl,
      isCreativeCommons,
      licenseNote,
      playable: true,
      availableFormats: formats,
    };
  }

  async inspectPlaylist(playlistId: string): Promise<YouTubePlaylistResult> {
    const cached = this.playlistCache.get(playlistId);
    if (cached) return cached;

    const existing = this.inFlightPlaylists.get(playlistId);
    if (existing) return existing;

    const promise = this.inspectPlaylistUncached(playlistId).finally(() => {
      this.inFlightPlaylists.delete(playlistId);
    });
    this.inFlightPlaylists.set(playlistId, promise);
    return promise;
  }

  private async inspectPlaylistUncached(playlistId: string): Promise<YouTubePlaylistResult> {
    const yt = await this.getClient();
    let pl = await yt.getPlaylist(playlistId);

    const maxItems = Math.min(Math.max(100, this.config.maxBatchJobs), 300);
    const seenIds = new Set<string>();
    const items: YouTubePlaylistEntry[] = [];

    const collectPage = (rawItems: unknown[]) => {
      for (const raw of rawItems) {
        if (items.length >= maxItems) break;
        const entry = parsePlaylistRawItem(raw);
        if (!entry || seenIds.has(entry.videoId)) continue;
        seenIds.add(entry.videoId);
        items.push(entry);
      }
    };

    const title = pl.info?.title || 'Playlist do YouTube';
    const author = pl.info?.author?.name;
    const initialThumb = pl.info?.thumbnails?.[0]?.url;

    collectPage(pl.items ?? []);

    while (pl.has_continuation && items.length < maxItems) {
      try {
        pl = await pl.getContinuation();
        const pageItems = pl.items ?? [];
        if (pageItems.length === 0) break;
        collectPage(pageItems);
      } catch {
        break;
      }
    }

    const result: YouTubePlaylistResult = {
      title,
      author,
      coverUrl: initialThumb || items[0]?.coverUrl,
      items,
    };

    if (items.length > 0) {
      this.playlistCache.set(playlistId, result);
    }

    return result;
  }

  async resolveValidatedMatchVideoId(options: {
    searchQuery: string;
    expectedTitle?: string;
    expectedArtist?: string;
    durationHintSeconds?: number;
  }): Promise<string> {
    const cacheKey = `${options.searchQuery.toLowerCase().trim()}|${(options.expectedTitle ?? '').toLowerCase().trim()}|${(options.expectedArtist ?? '').toLowerCase().trim()}|${options.durationHintSeconds ?? ''}`;
    const cached = this.matchCache.get(cacheKey);
    if (cached) return cached;

    const existing = this.inFlightMatches.get(cacheKey);
    if (existing) return existing;

    const promise = this.resolveValidatedMatchUncached(options)
      .then((videoId) => {
        this.matchCache.set(cacheKey, videoId);
        return videoId;
      })
      .finally(() => {
        this.inFlightMatches.delete(cacheKey);
      });
    this.inFlightMatches.set(cacheKey, promise);
    return promise;
  }

  private async resolveValidatedMatchUncached(options: {
    searchQuery: string;
    expectedTitle?: string;
    expectedArtist?: string;
    durationHintSeconds?: number;
  }): Promise<string> {
    let candidates: ExternalMatchCandidate[] = [];

    try {
      const yt = await this.getClient();
      const search = await yt.search(options.searchQuery, { type: 'video' });
      const rawVideos = (search.videos ?? []).slice(0, 8) as Array<{
        id?: string;
        content_id?: string;
        title?: { text?: string; toString?: () => string } | string;
        author?: { name?: string };
        duration?: { seconds?: number };
      }>;

      for (const v of rawVideos) {
        const id = v.id || v.content_id;
        if (!id) continue;
        const title =
          typeof v.title === 'string'
            ? v.title
            : v.title?.text || v.title?.toString?.() || '';
        if (!title) continue;
        candidates.push({
          id,
          title,
          channel: v.author?.name,
          durationSeconds: typeof v.duration?.seconds === 'number' ? v.duration.seconds : undefined,
        });
      }
    } catch {
      // Fall back to yt-dlp ytsearch below
    }

    if (candidates.length === 0) {
      const ytdlp = await this.resolveYtDlp();
      if (ytdlp) {
        candidates = await this.searchViaYtDlp(ytdlp, options.searchQuery);
      }
    }

    let expectedTitle = options.expectedTitle;
    let expectedArtist = options.expectedArtist ?? '';
    if (!expectedTitle && options.searchQuery.includes(' - ')) {
      const [artistPart, ...titleParts] = options.searchQuery.split(' - ');
      expectedArtist = artistPart.trim();
      expectedTitle = titleParts.join(' - ').trim();
    } else if (!expectedTitle) {
      expectedTitle = options.searchQuery;
    }

    const validation = validateExternalTrackMatch(
      {
        title: expectedTitle,
        artist: expectedArtist,
        durationSeconds: options.durationHintSeconds,
      },
      candidates,
    );

    if (!validation.matched) {
      throw new MediaHttpError(
        404,
        false,
        `Nenhuma fonte compatível validada (título, artista e duração) encontrada para "${expectedTitle}".`,
      );
    }

    return validation.matched.id;
  }

  private async searchViaYtDlp(
    ytdlp: YtDlpCommandSpec,
    searchQuery: string,
  ): Promise<ExternalMatchCandidate[]> {
    const args = [
      ...ytdlp.baseArgs,
      '--flat-playlist',
      '--skip-download',
      '--no-playlist',
      '--dump-single-json',
      `ytsearch8:${searchQuery}`,
    ];

    const res = await execProbeCmd(ytdlp.cmd, args, 15_000);
    if (!res.ok || !res.stdout) return [];

    try {
      const parsed = JSON.parse(res.stdout) as {
        entries?: Array<{
          id?: string;
          title?: string;
          uploader?: string;
          channel?: string;
          duration?: number;
        }>;
      };
      return (parsed.entries ?? [])
        .filter((e): e is { id: string; title: string; uploader?: string; channel?: string; duration?: number } =>
          Boolean(e.id && e.title),
        )
        .map((e) => ({
          id: e.id,
          title: e.title,
          channel: e.uploader || e.channel,
          durationSeconds: typeof e.duration === 'number' ? Math.round(e.duration) : undefined,
        }));
    } catch {
      return [];
    }
  }

  async downloadFormatToFile(options: {
    videoId?: string;
    searchQuery?: string;
    expectedTitle?: string;
    expectedArtist?: string;
    durationHintSeconds?: number;
    itag?: number;
    kind: 'audio' | 'video';
    resolutionHeight?: number;
    destPath: string;
    maxBytes: number;
    signal: AbortSignal;
    onProgress?: (percent: number) => void;
  }): Promise<{ filePath: string; mimeType: string; bitrateKbps?: number; bytesWritten: number }> {
    let resolvedVideoId = options.videoId;
    if (!resolvedVideoId && options.searchQuery) {
      resolvedVideoId = await this.resolveValidatedMatchVideoId({
        searchQuery: options.searchQuery,
        expectedTitle: options.expectedTitle,
        expectedArtist: options.expectedArtist,
        durationHintSeconds: options.durationHintSeconds,
      });
    }
    if (!resolvedVideoId) {
      throw new MediaHttpError(
        404,
        false,
        'Não foi possível localizar mídia correspondente validada para esta faixa.',
      );
    }

    const ytdlp = await this.resolveYtDlp();
    if (ytdlp) {
      try {
        return await this.downloadViaYtDlpWithFallbacks(ytdlp, {
          ...options,
          videoId: resolvedVideoId,
        });
      } catch (err) {
        if (options.signal.aborted) throw err;
        if (err instanceof MediaHttpError && err.statusCode === 413) throw err;

        log('warn', 'Todas as estratégias yt-dlp falharam; tentando fallback Innertube', {
          videoId: resolvedVideoId,
          kind: options.kind,
          error: err instanceof Error ? err.message : String(err),
        });

        try {
          return await this.downloadViaInnertubeFallback({
            ...options,
            videoId: resolvedVideoId,
          });
        } catch (fallbackErr) {
          if (options.signal.aborted) throw fallbackErr;
          throw err;
        }
      }
    }

    return this.downloadViaInnertubeFallback({ ...options, videoId: resolvedVideoId });
  }

  private buildYtDlpDownloadStrategies(
    kind: 'audio' | 'video',
    resolutionHeight?: number,
  ): YtDlpStrategy[] {
    const maxH = resolutionHeight ?? 720;

    if (kind === 'audio') {
      return [
        {
          name: 'default-audio',
          formatSelector: 'bestaudio[ext=m4a][abr<=192]/bestaudio[ext=m4a]/bestaudio[protocol^=m3u8]/bestaudio',
        },
        {
          name: 'visionos-hls-audio',
          extractorArgs: 'youtube:player_client=visionos',
          formatSelector: 'bestaudio[protocol^=m3u8]/bestaudio[ext=m4a]/bestaudio',
        },
        {
          name: 'web-safari-hls-audio',
          extractorArgs: 'youtube:player_client=web,web_safari',
          formatSelector: 'bestaudio[protocol^=m3u8]/bestaudio[ext=m4a]/bestaudio',
        },
      ];
    }

    return [
      {
        name: 'default-mp4',
        formatSelector: `bestvideo[height<=${maxH}][ext=mp4][vcodec^=avc1]+bestaudio[ext=m4a]/bestvideo[height<=${maxH}][vcodec^=avc1]+bestaudio/bestvideo[height<=${maxH}][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=${maxH}]+bestaudio/best[height<=${maxH}]`,
      },
      {
        name: 'visionos-hls-mp4',
        extractorArgs: 'youtube:player_client=visionos',
        formatSelector: `bestvideo[height<=${maxH}][vcodec^=avc1][protocol^=m3u8]+bestaudio[protocol^=m3u8]/bestvideo[height<=${maxH}][protocol^=m3u8]+bestaudio[protocol^=m3u8]/bestvideo[height<=${maxH}]+bestaudio/best[height<=${maxH}]`,
      },
      {
        name: 'web-safari-hls-mp4',
        extractorArgs: 'youtube:player_client=web,web_safari',
        formatSelector: `bestvideo[height<=${maxH}][vcodec^=avc1][protocol^=m3u8]+bestaudio[protocol^=m3u8]/bestvideo[height<=${maxH}][protocol^=m3u8]+bestaudio[protocol^=m3u8]/bestvideo[height<=${maxH}]+bestaudio/best[height<=${maxH}]`,
      },
    ];
  }

  private async cleanupPartialFilesForDest(destPath: string): Promise<void> {
    const dir = path.dirname(destPath);
    const base = path.basename(destPath, path.extname(destPath));
    try {
      const entries = await fs.readdir(dir);
      await Promise.all(
        entries
          .filter((name) => name === path.basename(destPath) || name.startsWith(`${base}.`))
          .map((name) => fs.unlink(path.join(dir, name)).catch(() => {})),
      );
    } catch {
      // ignore cleanup failures
    }
  }

  private async downloadViaYtDlpWithFallbacks(
    ytdlp: YtDlpCommandSpec,
    options: {
      videoId: string;
      kind: 'audio' | 'video';
      resolutionHeight?: number;
      destPath: string;
      maxBytes: number;
      signal: AbortSignal;
      onProgress?: (percent: number) => void;
    },
  ): Promise<{ filePath: string; mimeType: string; bitrateKbps?: number; bytesWritten: number }> {
    const strategies = this.buildYtDlpDownloadStrategies(options.kind, options.resolutionHeight);
    let lastError: Error | null = null;
    let triedRemoteEjs = false;

    for (let i = 0; i < strategies.length; i++) {
      if (options.signal.aborted) {
        throw new Error('Download cancelado.');
      }
      const strategy = strategies[i];
      await this.cleanupPartialFilesForDest(options.destPath);

      try {
        return await this.runYtDlpDownloadAttempt(ytdlp, options, strategy);
      } catch (err) {
        if (options.signal.aborted) throw err;
        lastError = err as Error;

        if (err instanceof MediaHttpError && err.statusCode === 413) {
          throw err;
        }

        const rawStderr = (err as Error & { rawStderr?: string }).rawStderr ?? '';
        if (!triedRemoteEjs && stderrNeedsRemoteEjs(rawStderr)) {
          triedRemoteEjs = true;
          await this.cleanupPartialFilesForDest(options.destPath);
          try {
            return await this.runYtDlpDownloadAttempt(ytdlp, options, {
              ...strategy,
              name: `${strategy.name}-remote-ejs`,
              remoteComponents: true,
            });
          } catch (ejsErr) {
            if (options.signal.aborted) throw ejsErr;
            lastError = ejsErr as Error;
          }
        }

        log('warn', 'Estratégia yt-dlp falhou; tentando próxima estratégia', {
          videoId: options.videoId,
          strategy: strategy.name,
          nextStrategy: strategies[i + 1]?.name ?? 'innertube-fallback',
          reason: lastError.message,
        });
      }
    }

    if (lastError instanceof MediaHttpError) {
      this.diagnostics?.recordHttpError({
        source: 'youtube',
        statusCode: lastError.statusCode,
        message: lastError.message,
      });
      throw lastError;
    }

    throw lastError ?? new MediaHttpError(502, true, 'Falha ao baixar mídia do YouTube.');
  }

  private async runYtDlpDownloadAttempt(
    ytdlp: YtDlpCommandSpec,
    options: {
      videoId: string;
      kind: 'audio' | 'video';
      destPath: string;
      maxBytes: number;
      signal: AbortSignal;
      onProgress?: (percent: number) => void;
    },
    strategy: YtDlpStrategy,
  ): Promise<{ filePath: string; mimeType: string; bitrateKbps?: number; bytesWritten: number }> {
    const targetSpec = `https://www.youtube.com/watch?v=${options.videoId}`;
    const lowMemoryMode = this.config.concurrency <= 1;

    // For audio, allow yt-dlp to pick native extension (m4a/webm/opus) safely via %(ext)s,
    // while for video --merge-output-format mp4 writes directly to destPath.
    const destDir = path.dirname(options.destPath);
    const destBase = path.basename(options.destPath, path.extname(options.destPath));
    const outputTemplate =
      options.kind === 'audio' ? path.join(destDir, `${destBase}.%(ext)s`) : options.destPath;

    const args = [
      ...ytdlp.baseArgs,
      ...this.buildJsRuntimeArgs(ytdlp, strategy.remoteComponents),
      ...(strategy.extractorArgs ? ['--extractor-args', strategy.extractorArgs] : []),
      '--ffmpeg-location',
      this.config.ffmpegPath,
      '--concurrent-fragments',
      lowMemoryMode ? '2' : '8',
      '--buffer-size',
      lowMemoryMode ? '32K' : '64K',
      '--http-chunk-size',
      lowMemoryMode ? '2M' : '10M',
      '--retries',
      '2',
      '--fragment-retries',
      '3',
      '--no-playlist',
      '--no-part',
      '--newline',
      '--max-filesize',
      String(options.maxBytes),
      '-f',
      strategy.formatSelector,
    ];

    if (options.kind === 'video') {
      args.push(
        '--merge-output-format',
        'mp4',
        '--postprocessor-args',
        'Merger+ffmpeg:-movflags +faststart',
      );
    }

    args.push('-o', outputTemplate, targetSpec);

    await new Promise<void>((resolve, reject) => {
      const proc = spawn(ytdlp.cmd, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      let settled = false;
      let stderrTail = '';
      let stdoutBuf = '';
      let lastPct = 0;

      const finishErr = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        options.signal.removeEventListener('abort', onAbort);
        reject(err);
      };

      const finishOk = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        options.signal.removeEventListener('abort', onAbort);
        resolve();
      };

      const killProc = () => {
        try {
          proc.kill('SIGTERM');
          setTimeout(() => {
            if (!proc.killed) proc.kill('SIGKILL');
          }, 1200).unref();
        } catch {
          // ignore
        }
      };

      const onAbort = () => {
        killProc();
        finishErr(new Error('Download cancelado.'));
      };
      options.signal.addEventListener('abort', onAbort, { once: true });

      const timeoutTimer = setTimeout(() => {
        killProc();
        finishErr(new MediaHttpError(504, true, 'Tempo limite excedido ao baixar mídia do YouTube.'));
      }, this.config.ffmpegTimeoutMs);

      proc.stdout.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? '';
        for (const line of lines) {
          const m = /\[download\]\s+(\d+(?:\.\d+)?)%/.exec(line);
          if (m) {
            const pct = Math.min(100, Math.max(0, Math.round(Number.parseFloat(m[1]))));
            if (pct > lastPct) {
              lastPct = pct;
              options.onProgress?.(pct);
            }
          }
        }
      });

      proc.stderr.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2500);
      });

      proc.on('error', (err) => {
        finishErr(new Error(`Falha ao iniciar extrator de mídia: ${err.message}`));
      });

      proc.on('close', (code) => {
        if (options.signal.aborted) {
          finishErr(new Error('Download cancelado.'));
          return;
        }
        if (code !== 0) {
          const classified = classifyYtDlpError(stderrTail) as MediaHttpError & { rawStderr?: string };
          classified.rawStderr = stderrTail;
          finishErr(classified);
          return;
        }
        options.onProgress?.(100);
        finishOk();
      });
    });

    let actualPath = options.destPath;
    if (options.kind === 'audio') {
      const entries = await fs.readdir(destDir);
      const matched = entries.find((name) => name.startsWith(`${destBase}.`) && !name.endsWith('.part'));
      if (matched) {
        actualPath = path.join(destDir, matched);
      }
    }

    const stat = await fs.stat(actualPath);
    if (stat.size <= 0) {
      throw new MediaHttpError(502, true, 'Arquivo baixado está vazio.');
    }

    const ext = path.extname(actualPath).toLowerCase();
    return {
      filePath: actualPath,
      mimeType: options.kind === 'video' ? 'video/mp4' : ext === '.webm' ? 'audio/webm' : 'audio/mp4',
      bytesWritten: stat.size,
    };
  }

  private async downloadInnertubeFormatStream(options: {
    streamUrl: string;
    expectedBytes?: number;
    destPath: string;
    maxBytes: number;
    userAgent: string;
    label: string;
    signal: AbortSignal;
    onProgress?: (percent: number) => void;
  }): Promise<number> {
    let totalExpected = options.expectedBytes;
    const handle = await fs.open(options.destPath, 'w');
    const chunkSize = 1024 * 1024;
    let bytesWritten = 0;

    try {
      while (true) {
        if (options.signal.aborted) throw new Error('Download cancelado.');
        const start = bytesWritten;
        const end = totalExpected
          ? Math.min(totalExpected - 1, start + chunkSize - 1)
          : start + chunkSize - 1;

        let res: Response | null = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          res = await fetch(options.streamUrl, {
            headers: { Range: `bytes=${start}-${end}`, 'User-Agent': options.userAgent },
            signal: options.signal,
          });
          if (res.status === 206 || res.status === 200) break;
          const err = this.classifyHttpError(res.status, options.label);
          if (!err.transient) throw err;
          await new Promise((r) => setTimeout(r, computeBackoffWithJitter(attempt)));
        }

        if (!res || (res.status !== 206 && res.status !== 200)) {
          throw this.classifyHttpError(res?.status ?? 502, options.label);
        }

        if (!totalExpected) {
          totalExpected = parseTotalFromContentRange(res.headers.get('content-range'));
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.byteLength === 0) break;
        bytesWritten += buf.byteLength;
        if (bytesWritten > options.maxBytes) {
          throw new MediaHttpError(
            413,
            false,
            'O arquivo selecionado excede o limite de tamanho permitido pelo servidor.',
          );
        }
        await handle.write(buf);
        if (totalExpected) {
          options.onProgress?.(Math.min(100, Math.round((bytesWritten / totalExpected) * 100)));
        }
        if ((totalExpected && bytesWritten >= totalExpected) || res.status === 200) break;
      }
      return bytesWritten;
    } finally {
      await handle.close();
    }
  }

  private async downloadViaInnertubeFallback(options: {
    videoId: string;
    itag?: number;
    kind: 'audio' | 'video';
    resolutionHeight?: number;
    destPath: string;
    maxBytes: number;
    signal: AbortSignal;
    onProgress?: (percent: number) => void;
  }): Promise<{ filePath: string; mimeType: string; bitrateKbps?: number; bytesWritten: number }> {
    const yt = await this.getClient();
    const clients: Array<{ name: 'IOS' | 'ANDROID'; userAgent: string }> = [
      { name: 'IOS', userAgent: IOS_USER_AGENT },
      { name: 'ANDROID', userAgent: ANDROID_USER_AGENT },
    ];

    let lastErr: Error | null = null;

    for (const c of clients) {
      if (options.signal.aborted) throw new Error('Download cancelado.');
      try {
        const info = await yt.getBasicInfo(options.videoId, { client: c.name });
        if (info.playability_status?.status && info.playability_status.status !== 'OK') {
          lastErr = new MediaHttpError(
            404,
            false,
            info.playability_status.reason || 'Vídeo indisponível no YouTube.',
          );
          continue;
        }

        const adaptive = info.streaming_data?.adaptive_formats ?? [];
        const progressive = info.streaming_data?.formats ?? [];

        if (options.kind === 'audio') {
          const audioStreams = adaptive
            .filter((f) => f.has_audio && !f.has_video)
            .sort((a, b) => {
              const aMp4 = (a.mime_type ?? '').includes('audio/mp4') ? 1 : 0;
              const bMp4 = (b.mime_type ?? '').includes('audio/mp4') ? 1 : 0;
              if (aMp4 !== bMp4) return bMp4 - aMp4;
              return (b.bitrate ?? 0) - (a.bitrate ?? 0);
            });

          const fmt =
            (options.itag ? audioStreams.find((f) => f.itag === options.itag) : undefined) ??
            audioStreams[0];
          if (!fmt) {
            lastErr = new MediaHttpError(404, false, 'Stream de áudio não disponível.');
            continue;
          }

          const streamUrl = await fmt.decipher(yt.session.player);
          const bytesWritten = await this.downloadInnertubeFormatStream({
            streamUrl,
            expectedBytes: fmt.content_length,
            destPath: options.destPath,
            maxBytes: options.maxBytes,
            userAgent: c.userAgent,
            label: `audio (${options.videoId})`,
            signal: options.signal,
            onProgress: options.onProgress,
          });

          return {
            filePath: options.destPath,
            mimeType: fmt.mime_type || 'audio/mp4',
            bitrateKbps: fmt.bitrate ? Math.round(fmt.bitrate / 1000) : undefined,
            bytesWritten,
          };
        }

        // Video mode: prefer adaptive video (<= resolutionHeight, avc1/mp4) + adaptive audio, muxed via FFmpeg
        const maxH = options.resolutionHeight ?? 720;
        const videoStreams = adaptive
          .filter((f) => f.has_video && !f.has_audio)
          .map((f) => {
            const m = /^(\d{3,4})p/i.exec(f.quality_label || '');
            const height = m ? Number.parseInt(m[1], 10) : (f.height ?? 0);
            const mime = (f.mime_type ?? '').toLowerCase();
            return {
              fmt: f,
              height,
              isAvc: mime.includes('avc1'),
              isMp4: mime.includes('video/mp4'),
            };
          })
          .filter((v) => v.height > 0 && v.height <= maxH)
          .sort((a, b) => {
            if (a.height !== b.height) return b.height - a.height;
            const scoreA = (a.isAvc ? 100 : a.isMp4 ? 50 : 10) + ((a.fmt.fps ?? 30) >= 60 ? 5 : 0);
            const scoreB = (b.isAvc ? 100 : b.isMp4 ? 50 : 10) + ((b.fmt.fps ?? 30) >= 60 ? 5 : 0);
            return scoreB - scoreA;
          });

        const audioStreams = adaptive
          .filter((f) => f.has_audio && !f.has_video)
          .sort((a, b) => {
            const aMp4 = (a.mime_type ?? '').includes('audio/mp4') ? 1 : 0;
            const bMp4 = (b.mime_type ?? '').includes('audio/mp4') ? 1 : 0;
            if (aMp4 !== bMp4) return bMp4 - aMp4;
            return (b.bitrate ?? 0) - (a.bitrate ?? 0);
          });

        const bestVid = videoStreams[0];
        const bestAud = audioStreams[0];

        if (bestVid && bestAud) {
          const base = options.destPath.replace(/\.[^.]+$/, '');
          const rawVidPath = `${base}.innertube-vid.mp4`;
          const rawAudPath = `${base}.innertube-aud.m4a`;
          try {
            const [vidUrl, audUrl] = await Promise.all([
              bestVid.fmt.decipher(yt.session.player),
              bestAud.decipher(yt.session.player),
            ]);

            await this.downloadInnertubeFormatStream({
              streamUrl: vidUrl,
              expectedBytes: bestVid.fmt.content_length,
              destPath: rawVidPath,
              maxBytes: options.maxBytes,
              userAgent: c.userAgent,
              label: `video (${options.videoId})`,
              signal: options.signal,
              onProgress: (p) => options.onProgress?.(Math.round(p * 0.7)),
            });

            await this.downloadInnertubeFormatStream({
              streamUrl: audUrl,
              expectedBytes: bestAud.content_length,
              destPath: rawAudPath,
              maxBytes: options.maxBytes,
              userAgent: c.userAgent,
              label: `audio (${options.videoId})`,
              signal: options.signal,
              onProgress: (p) => options.onProgress?.(70 + Math.round(p * 0.2)),
            });

            const audIsAac = (bestAud.mime_type ?? '').toLowerCase().includes('mp4a');
            await muxToMp4(this.config, {
              videoPath: rawVidPath,
              audioPath: rawAudPath,
              outputPath: options.destPath,
              metadata: { title: info.basic_info.title || 'YouTube Video', artist: info.basic_info.author || 'YouTube' },
              durationSeconds: info.basic_info.duration,
              videoCodecCopy: bestVid.isAvc,
              audioCodecCopy: audIsAac,
              signal: options.signal,
              onProgress: (p) => options.onProgress?.(90 + Math.round(p * 0.1)),
            });

            const stat = await fs.stat(options.destPath);
            return {
              filePath: options.destPath,
              mimeType: 'video/mp4',
              bytesWritten: stat.size,
            };
          } finally {
            await Promise.all([
              fs.unlink(rawVidPath).catch(() => {}),
              fs.unlink(rawAudPath).catch(() => {}),
            ]);
          }
        }

        // Fallback to muxed progressive stream if adaptive pair unavailable
        const muxed = progressive
          .filter((f) => f.has_video && f.has_audio)
          .sort((a, b) => (b.height ?? 0) - (a.height ?? 0))[0];
        if (!muxed) {
          lastErr = new MediaHttpError(404, false, 'Nenhum formato de vídeo compatível disponível.');
          continue;
        }

        const rawMuxPath = `${options.destPath}.innertube-mux.mp4`;
        try {
          const muxUrl = await muxed.decipher(yt.session.player);
          await this.downloadInnertubeFormatStream({
            streamUrl: muxUrl,
            expectedBytes: muxed.content_length,
            destPath: rawMuxPath,
            maxBytes: options.maxBytes,
            userAgent: c.userAgent,
            label: `video (${options.videoId})`,
            signal: options.signal,
            onProgress: (p) => options.onProgress?.(Math.round(p * 0.9)),
          });

          const mime = (muxed.mime_type ?? '').toLowerCase();
          await muxToMp4(this.config, {
            videoPath: rawMuxPath,
            outputPath: options.destPath,
            metadata: { title: info.basic_info.title || 'YouTube Video', artist: info.basic_info.author || 'YouTube' },
            durationSeconds: info.basic_info.duration,
            videoCodecCopy: mime.includes('avc1') || mime.includes('video/mp4'),
            audioCodecCopy: mime.includes('mp4a') || mime.includes('video/mp4'),
            signal: options.signal,
            onProgress: (p) => options.onProgress?.(90 + Math.round(p * 0.1)),
          });

          const stat = await fs.stat(options.destPath);
          return {
            filePath: options.destPath,
            mimeType: 'video/mp4',
            bytesWritten: stat.size,
          };
        } finally {
          await fs.unlink(rawMuxPath).catch(() => {});
        }
      } catch (err) {
        if (options.signal.aborted) throw err;
        lastErr = err as Error;
        await fs.unlink(options.destPath).catch(() => {});
      }
    }

    throw lastErr ?? new MediaHttpError(403, false, 'Não foi possível baixar a mídia do YouTube.');
  }
}
