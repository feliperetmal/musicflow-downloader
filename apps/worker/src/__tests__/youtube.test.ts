import { describe, expect, it, vi } from 'vitest';
import { createWorkerApp } from '../app.js';
import { loadConfig } from '../config.js';
import { BoundedTtlCache, classifyYtDlpError } from '../services/youtube-streams.js';

describe('YouTube extraction helpers & BoundedTtlCache', () => {
  it('evicts least-recently-used entries and respects TTL in BoundedTtlCache', () => {
    vi.useFakeTimers();
    try {
      const cache = new BoundedTtlCache<string, number>(2, 1000);
      cache.set('a', 1);
      cache.set('b', 2);

      // Refresh 'a' so 'b' becomes LRU
      expect(cache.get('a')).toBe(1);
      cache.set('c', 3);

      expect(cache.get('b')).toBeUndefined();
      expect(cache.get('a')).toBe(1);
      expect(cache.get('c')).toBe(3);

      vi.advanceTimersByTime(1001);
      expect(cache.get('a')).toBeUndefined();
      expect(cache.get('c')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('classifies yt-dlp errors into clear Portuguese messages without leaking stack traces', () => {
    const botErr = classifyYtDlpError(
      'ERROR: [youtube] xyz: Sign in to confirm you’re not a bot. Use --cookies',
    );
    expect(botErr.statusCode).toBe(403);
    expect(botErr.transient).toBe(false);
    expect(botErr.message).toContain('verificação ou cookies');

    const ageErr = classifyYtDlpError('ERROR: Sign in to confirm your age. This video may be inappropriate');
    expect(ageErr.statusCode).toBe(403);
    expect(ageErr.message).toContain('restrição de idade');

    const privErr = classifyYtDlpError('ERROR: [youtube] xyz: Private video');
    expect(privErr.statusCode).toBe(404);
    expect(privErr.message).toContain('privado');

    const sizeErr = classifyYtDlpError('File is larger than max-filesize (209715200 bytes)');
    expect(sizeErr.statusCode).toBe(413);
    expect(sizeErr.transient).toBe(false);
    expect(sizeErr.message).toContain('limite de tamanho');

    const rateErr = classifyYtDlpError('HTTP Error 429: Too Many Requests');
    expect(rateErr.statusCode).toBe(429);
    expect(rateErr.transient).toBe(true);

    const unknownErr = classifyYtDlpError('Traceback (most recent call last):\n  File "yt_dlp/..."');
    expect(unknownErr.statusCode).toBe(502);
    expect(unknownErr.message).not.toContain('Traceback');
  });

  it('detects updated yt-dlp in worker app extractor status', async () => {
    const config = loadConfig({
      ...process.env,
      WORKER_API_SECRET: 'test-secret',
    });
    const ctx = createWorkerApp(config);
    try {
      let status = ctx.queue.getYouTubeExtractorStatus();
      for (let i = 0; i < 30 && !status.ytDlpAvailable; i++) {
        await new Promise((r) => setTimeout(r, 100));
        status = ctx.queue.getYouTubeExtractorStatus();
      }
      expect(status.ytDlpAvailable).toBe(true);
      expect(status.ytDlpVersion).toBeTruthy();
    } finally {
      await ctx.queue.shutdown();
    }
  });
});
