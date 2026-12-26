const { open } = require('node:fs/promises');

const maxFragmentBytes = 24 * 1024 * 1024;

async function boxAt(file, offset, length) {
  if (offset + 8 > length) return;
  const header = Buffer.alloc(8);
  const { bytesRead } = await file.read(header, 0, 8, offset);
  if (bytesRead !== 8) return;
  const size = header.readUInt32BE(0);
  if (size < 8 || size > maxFragmentBytes) throw new Error('This video cannot be previewed while downloading.');
  if (offset + size > length) return;
  return { type: header.toString('ascii', 4), size };
}

async function readFragment(filename, offset) {
  if (!Number.isSafeInteger(offset) || offset < 0) return { unsupported: true };
  let file;
  try {
    file = await open(filename, 'r');
    const { size } = await file.stat();
    const first = await boxAt(file, offset, size);
    if (!first) return {};
    if (first.type === 'mfra') return { done: true };
    const second = await boxAt(file, offset + first.size, size);
    if (!second) return {};
    if (offset ? first.type !== 'moof' || second.type !== 'mdat' : first.type !== 'ftyp' || second.type !== 'moov') {
      return { unsupported: true };
    }
    const combined = first.size + second.size;
    if (combined > maxFragmentBytes) return { unsupported: true };
    const data = Buffer.allocUnsafe(combined);
    if ((await file.read(data, 0, combined, offset)).bytesRead !== combined) return {};
    const result = { bytes: new Uint8Array(data), offset: offset + combined };
    if (!offset) {
      const marker = data.indexOf('avcC');
      if (marker < 0 || marker + 8 > data.length || data[marker + 4] !== 1) return { unsupported: true };
      const video = 'avc1.' + data.subarray(marker + 5, marker + 8).toString('hex');
      if (data.includes('soun') && !data.includes('mp4a')) return { unsupported: true };
      result.mime = 'video/mp4; codecs="' + video + (data.includes('mp4a') ? ',mp4a.40.2' : '') + '"';
    }
    return result;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EBUSY') return {};
    return { unsupported: true };
  } finally {
    await file?.close();
  }
}

module.exports = { readFragment };
