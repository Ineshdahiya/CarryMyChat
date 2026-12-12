/*
 * CarryMyChat — small ZIP writer and reader.
 *
 * A handoff bundle is a ZIP, and this extension has no build step and no
 * dependencies, so the archive is written here. Only what the bundle needs is
 * supported: files added by path, deflate or store, no encryption, no
 * Zip64 (bundles above 4 GB are refused before this is reached).
 *
 * Deflate uses the browser's CompressionStream. When that is missing the entry
 * is stored uncompressed instead, which is a bigger archive but still valid.
 */
(() => {
  'use strict';

  const CH = (globalThis.CH = globalThis.CH || {});

  const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let index = 0; index < 256; index += 1) {
      let value = index;
      for (let bit = 0; bit < 8; bit += 1) {
        value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
      }
      table[index] = value >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (let index = 0; index < bytes.length; index += 1) {
      crc = CRC_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  /**
   * Archive paths come from the page and from the user's folder, so they are
   * untrusted: no absolute paths, no "..", no backslashes, no control chars.
   */
  function sanitizePath(value) {
    const raw = String(value == null ? '' : value).replace(/\\/g, '/');
    const parts = [];
    for (const part of raw.split('/')) {
      const piece = part
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .replace(/[:*?"<>|]/g, '_')
        .trim()
        .replace(/^\.+$/, '');
      if (!piece) continue;
      parts.push(piece.slice(0, 120));
    }
    const path = parts.join('/');
    return path.slice(0, 400);
  }

  function toBytes(data) {
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return new TextEncoder().encode(String(data == null ? '' : data));
  }

  async function deflateRaw(bytes) {
    if (typeof CompressionStream !== 'function' || typeof Response !== 'function') return null;
    try {
      const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch {
      return null;
    }
  }

  async function inflateRaw(bytes) {
    if (typeof DecompressionStream !== 'function' || typeof Response !== 'function') {
      throw new Error('This browser cannot unzip (no DecompressionStream).');
    }
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  function dosTime(date) {
    const when = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
    const year = Math.max(1980, when.getFullYear());
    return {
      time: (when.getHours() << 11) | (when.getMinutes() << 5) | Math.floor(when.getSeconds() / 2),
      date: ((year - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate(),
    };
  }

  /**
   * @param {{path: string, data: Uint8Array|string, date?: Date}[]} entries
   * @returns {Promise<Uint8Array>} the archive
   */
  async function create(entries) {
    const encoder = new TextEncoder();
    const stamp = dosTime(new Date());
    const prepared = [];
    const used = new Set();
    let uncompressedTotal = 0;

    for (const entry of entries || []) {
      const name = sanitizePath(entry && entry.path);
      if (!name) continue;
      // Two files may legitimately be called the same thing; the bundle avoids
      // it, but never silently drop one here.
      let unique = name;
      let copy = 2;
      while (used.has(unique)) {
        const dot = name.lastIndexOf('.');
        unique = dot > 0
          ? `${name.slice(0, dot)} (${copy})${name.slice(dot)}`
          : `${name} (${copy})`;
        copy += 1;
      }
      used.add(unique);

      const bytes = toBytes(entry.data);
      uncompressedTotal += bytes.length;
      if (uncompressedTotal > 4 * 1024 * 1024 * 1024) {
        throw new Error('The bundle is larger than 4 GB, which ZIP without Zip64 cannot hold.');
      }

      const time = dosTime(entry.date || new Date());
      const deflated = bytes.length > 64 ? await deflateRaw(bytes) : null;
      const compress = deflated && deflated.length < bytes.length;

      prepared.push({
        name: encoder.encode(unique),
        method: compress ? 8 : 0,
        crc: crc32(bytes),
        body: compress ? deflated : bytes,
        size: bytes.length,
        time: time.time,
        date: time.date,
      });
    }

    let localSize = 0;
    let centralSize = 0;
    for (const item of prepared) {
      localSize += 30 + item.name.length + item.body.length;
      centralSize += 46 + item.name.length;
    }
    const out = new Uint8Array(localSize + centralSize + 22);
    const view = new DataView(out.buffer);
    let offset = 0;
    const offsets = [];

    for (const item of prepared) {
      offsets.push(offset);
      view.setUint32(offset, 0x04034b50, true);
      view.setUint16(offset + 4, 20, true);
      view.setUint16(offset + 6, 0x0800, true); // UTF-8 names
      view.setUint16(offset + 8, item.method, true);
      view.setUint16(offset + 10, item.time, true);
      view.setUint16(offset + 12, item.date, true);
      view.setUint32(offset + 14, item.crc, true);
      view.setUint32(offset + 18, item.body.length, true);
      view.setUint32(offset + 22, item.size, true);
      view.setUint16(offset + 26, item.name.length, true);
      view.setUint16(offset + 28, 0, true);
      out.set(item.name, offset + 30);
      out.set(item.body, offset + 30 + item.name.length);
      offset += 30 + item.name.length + item.body.length;
    }

    const centralStart = offset;
    prepared.forEach((item, index) => {
      view.setUint32(offset, 0x02014b50, true);
      view.setUint16(offset + 4, 20, true);
      view.setUint16(offset + 6, 20, true);
      view.setUint16(offset + 8, 0x0800, true);
      view.setUint16(offset + 10, item.method, true);
      view.setUint16(offset + 12, item.time, true);
      view.setUint16(offset + 14, item.date, true);
      view.setUint32(offset + 16, item.crc, true);
      view.setUint32(offset + 20, item.body.length, true);
      view.setUint32(offset + 24, item.size, true);
      view.setUint16(offset + 28, item.name.length, true);
      view.setUint16(offset + 30, 0, true);
      view.setUint16(offset + 32, 0, true);
      view.setUint16(offset + 34, 0, true);
      view.setUint16(offset + 36, 0, true);
      view.setUint32(offset + 38, 0, true);
      view.setUint32(offset + 42, offsets[index], true);
      out.set(item.name, offset + 46);
      offset += 46 + item.name.length;
    });

    view.setUint32(offset, 0x06054b50, true);
    view.setUint16(offset + 4, 0, true);
    view.setUint16(offset + 6, 0, true);
    view.setUint16(offset + 8, prepared.length, true);
    view.setUint16(offset + 10, prepared.length, true);
    view.setUint32(offset + 12, offset - centralStart, true);
    view.setUint32(offset + 16, centralStart, true);
    view.setUint16(offset + 20, 0, true);

    return out;
  }

  /**
   * Read a ZIP the user picked, so a conversation export already saved as an
   * archive can be used as an input. Only stored and deflated entries.
   *
   * @param {Uint8Array} bytes
   * @returns {Promise<{path: string, data: Uint8Array}[]>}
   */
  async function read(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let eocd = -1;
    for (let index = bytes.length - 22; index >= Math.max(0, bytes.length - 66000); index -= 1) {
      if (view.getUint32(index, true) === 0x06054b50) {
        eocd = index;
        break;
      }
    }
    if (eocd < 0) throw new Error('That file is not a ZIP archive.');

    const count = view.getUint16(eocd + 10, true);
    let offset = view.getUint32(eocd + 16, true);
    const decoder = new TextDecoder();
    const files = [];

    for (let index = 0; index < count; index += 1) {
      if (offset + 46 > bytes.length || view.getUint32(offset, true) !== 0x02014b50) break;
      const method = view.getUint16(offset + 10, true);
      const compressedSize = view.getUint32(offset + 20, true);
      const nameLength = view.getUint16(offset + 28, true);
      const extraLength = view.getUint16(offset + 30, true);
      const commentLength = view.getUint16(offset + 32, true);
      const localOffset = view.getUint32(offset + 42, true);
      const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));

      if (localOffset + 30 <= bytes.length) {
        const localNameLength = view.getUint16(localOffset + 26, true);
        const localExtra = view.getUint16(localOffset + 28, true);
        const start = localOffset + 30 + localNameLength + localExtra;
        const body = bytes.subarray(start, start + compressedSize);
        if (!name.endsWith('/')) {
          if (method === 0) files.push({ path: name, data: body });
          else if (method === 8) files.push({ path: name, data: await inflateRaw(body) });
        }
      }

      offset += 46 + nameLength + extraLength + commentLength;
    }

    return files;
  }

  CH.zip = { create, read, crc32, sanitizePath };
})();
