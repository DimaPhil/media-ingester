import { Readable } from 'node:stream';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isPublicAddress, publicUrl, safeRequest, saveStream } from '../src/safe-fetch.js';
import { driveId, telegramReference } from '../src/sources.js';

describe('source network policies', () => {
  it.each([
    '127.0.0.1',
    '10.0.0.1',
    '172.16.1.1',
    '192.168.0.1',
    '169.254.169.254',
    '100.100.100.200',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    '::ffff:127.0.0.1',
    'fc00::1',
    'fe80::1',
    '2001:db8::1',
    '2002:7f00:1::',
    '2::1',
    '64:ff9b::7f00:1',
    '3fff::1',
    '192.0.0.8',
    '192.0.2.1',
    '198.18.0.1',
    '198.19.255.255',
    '198.51.100.7',
    '203.0.113.9',
    '240.0.0.1',
    '255.255.255.255',
    'garbage',
  ])('blocks private/reserved %s', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });
  // Neighbors of reserved /24s are public, e.g. WordPress.com media at 192.0.7x.x.
  it.each([
    '1.1.1.1',
    '8.8.8.8',
    '192.0.78.9',
    '198.51.1.1',
    '203.0.1.1',
    '2606:4700:4700::1111',
    '[2a00:1450::1]',
  ])('permits public %s', (address) => expect(isPublicAddress(address)).toBe(true));
  it('rejects unsupported URLs, credentials and private destinations before connection', async () => {
    await expect(publicUrl('not-a-url')).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(publicUrl('file:///etc/passwd')).rejects.toThrow();
    await expect(publicUrl('https://user:pass@example.com')).rejects.toThrow();
    await expect(publicUrl('http://[::1]/')).rejects.toThrow();
    await expect(
      safeRequest('http://127.0.0.1/', { signal: new AbortController().signal }),
    ).rejects.toThrow('Private');
    const result = await publicUrl('https://1.1.1.1/file');
    expect(result.address).toBe('1.1.1.1');
    expect(result.family).toBe(4);
  });
  it('limits streamed bytes without buffering the whole source', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stream-'));
    try {
      const saved = await saveStream(
        Readable.from([Buffer.from('123'), Buffer.from('45')]),
        join(root, 'good'),
        5,
        new AbortController().signal,
      );
      expect(await readFile(join(root, 'good'), 'utf8')).toBe('12345');
      expect(saved.fingerprint).toBe(
        '5994471abb01112afcc18159f6cc74b4f511b99806da59b3caf5a9c173cacfc5',
      );
      await expect(
        saveStream(
          Readable.from([Buffer.from('123456')]),
          join(root, 'bad'),
          5,
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: 'media_too_large', details: { maxBytes: 5 } });
      const dropped = new Readable({
        read() {
          this.destroy(Object.assign(new Error('socket'), { code: 'ECONNRESET' }));
        },
      });
      await expect(
        saveStream(dropped, join(root, 'reset'), 5, new AbortController().signal),
      ).rejects.toMatchObject({ code: 'source_unavailable', retryable: true });
      await expect(
        saveStream(
          Readable.from(['x']),
          join(root, 'missing', 'file'),
          5,
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('parses only supported Google Drive and Telegram sources', () => {
    expect(() => driveId('not-a-url')).toThrow('absolute');
    expect(() => telegramReference('not-a-url')).toThrow('absolute');
    expect(driveId('https://drive.google.com/file/d/abc_123/view')).toBe('abc_123');
    expect(driveId('https://drive.google.com/open?id=abc')).toBe('abc');
    expect(() => driveId('https://evil.com/file/d/abc')).toThrow();
    expect(() => driveId('https://drive.google.com/drive/folders/abc')).toThrow();
    expect(telegramReference('https://t.me/channel/12')).toEqual({ chat: '@channel', message: 12 });
    expect(telegramReference('https://t.me/c/123/14')).toEqual({ chat: '-100123', message: 14 });
    expect(telegramReference('tg://chat/-100123/14')).toEqual({ chat: '-100123', message: 14 });
    expect(telegramReference('tg://chat/123456/42')).toEqual({ chat: '123456', message: 42 });
    for (const uri of [
      'tg://chat/@user/42',
      'tg://chat/123/0',
      'tg://chat/123/42?foo=1',
      'tg://chat/123/99999999999999999999',
    ])
      expect(() => telegramReference(uri)).toThrow();
    expect(telegramReference('https://t.me/c/123/456/789')).toEqual({
      chat: '-100123',
      message: 789,
    });
    expect(telegramReference('https://t.me/channel/456/789')).toEqual({
      chat: '@channel',
      message: 789,
    });
    expect(() => telegramReference('https://t.me/channel/12/not-a-message')).toThrow();
    expect(() => telegramReference('https://t.me/channel/12?comment=34')).toThrow();
    expect(() => telegramReference('https://evil.com/channel/12')).toThrow();
    expect(() => telegramReference('https://t.me/channel/abc')).toThrow();
  });
});
