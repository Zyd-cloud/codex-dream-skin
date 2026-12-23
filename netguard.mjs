import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";

const MiB = 1024 * 1024;
export const LIMIT = Object.freeze({ metadata: MiB, catalog: 4 * MiB, thumbnail: 8 * MiB, zip: 64 * MiB });

// The header describes the wire representation. The stream can be larger
// after decompression, and can also arrive without a Content-Length at all.
export async function consume(response, limit, write, signal) {
  const reader = response.body?.getReader();
  try {
    if (!response.ok) throw new Error('HTTP ' + response.status);
    if (!reader) throw new Error('Empty response');
    const raw = response.headers.get('content-length');
    if (raw !== null && (!/^\d+$/.test(raw) || Number(raw) > limit)) throw new Error('Invalid or excessive Content-Length');
    let size = 0;
    for (;;) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error('Download size limit exceeded');
      write(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    if (raw !== null && !response.headers.has('content-encoding') && Number(raw) !== size) throw new Error('Truncated response');
    return size;
  } catch (error) {
    try { await reader?.cancel(); } catch {}
    throw error;
  } finally { reader?.releaseLock(); }
}

export async function fetchJson(url, limit, signal) {
  const response = await fetch(url, { signal });
  const chunks = [];
  await consume(response, limit, (chunk) => chunks.push(chunk), signal);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function checkZip(fd, size) {
  // Only commit a complete archive. The engine validates and streams each
  // individual entry into its own staging directory before installation.
  const tail = Buffer.alloc(Math.min(size, 65535 + 22));
  fs.readSync(fd, tail, 0, tail.length, size - tail.length);
  const end = tail.lastIndexOf('PK\x05\x06', 'latin1');
  if (end < 0 || end + 22 > tail.length || end + 22 + tail.readUInt16LE(end + 20) !== tail.length ||
      !tail.readUInt16LE(end + 10) || tail.readUInt32LE(end + 12) + tail.readUInt32LE(end + 16) > size - tail.length + end) {
    throw new Error('Incomplete ZIP archive');
  }
}

export async function download(url, target, { kind, signal, expectedSize, sha256 }) {
  const limit = LIMIT[kind];
  if (kind !== 'zip' && kind !== 'thumbnail') throw new Error('Invalid download type');
  if (expectedSize != null && (!Number.isSafeInteger(expectedSize) || expectedSize < 1 || expectedSize > limit)) {
    throw new Error('Invalid package size');
  }
  if (sha256 != null && !/^[a-f\d]{64}$/i.test(sha256)) throw new Error('Invalid SHA-256');
  const staging = target + '.' + randomUUID() + '.part';
  let fd;
  try {
    fd = fs.openSync(staging, 'wx+');
    const res = await fetch(url, { signal });
    const hash = createHash('sha256');
    const size = await consume(res, expectedSize ?? limit, (chunk) => {
      hash.update(chunk);
      let offset = 0;
      while (offset < chunk.length) {
        const written = fs.writeSync(fd, chunk, offset, chunk.length - offset);
        if (!written) throw new Error('Failed to save download');
        offset += written;
      }
    }, signal);
    if (expectedSize != null && size !== expectedSize) throw new Error('包大小不符');
    if (sha256 && hash.digest('hex') !== sha256.toLowerCase()) throw new Error('包 SHA-256 与审核元数据不符');
    const head = Buffer.alloc(4);
    fs.readSync(fd, head, 0, 4, 0);
    if (kind === 'thumbnail') {
      if (!/^image\//i.test(res.headers.get('content-type') || '') || size < 512 || head.readUIntBE(0, 3) !== 0xffd8ff) {
        throw new Error('Invalid thumbnail');
      }
    } else {
      if (head.readUInt32LE(0) !== 0x04034b50) throw new Error('Invalid ZIP');
      checkZip(fd, size);
    }
    fs.closeSync(fd);
    fd = undefined;
    signal?.throwIfAborted();
    fs.renameSync(staging, target);
    return size;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmSync(staging, { force: true });
  }
}
