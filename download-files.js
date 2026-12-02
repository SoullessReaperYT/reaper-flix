const { open, rename, unlink } = require('node:fs/promises');
const { randomUUID } = require('node:crypto');

function httpUrl(value, base) {
  const url = new URL(value, base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Use an HTTP or HTTPS link without embedded credentials.');
  }
  return url.href;
}

async function writeDownload(destination, signal, write) {
  signal.throwIfAborted();
  const temporary = destination + '.' + randomUUID() + '.part';
  const file = await open(temporary, 'wx');
  try {
    try {
      await write(file);
    } finally {
      await file.close();
    }
    signal.throwIfAborted();
    await rename(temporary, destination);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

module.exports = { httpUrl, writeDownload };
