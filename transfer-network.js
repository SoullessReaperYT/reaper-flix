const { setTimeout: delay } = require('node:timers/promises');

class RetryableTransferError extends Error {}
class StreamTransferError extends RetryableTransferError {}

class RateLimitError extends Error {
  constructor(retryAfter) {
    super('The server is rate limiting downloads. Reaper Flix will wait before starting another transfer.');
    const text = typeof retryAfter === 'string' ? retryAfter.trim() : '';
    const time = /^\d+$/.test(text) ? Date.now() + Number(text) * 1000 : Date.parse(text);
    this.retryAt = Number.isFinite(time) ? Math.max(Date.now() + 1000, time) : Date.now() + 60000;
  }
}

function rateLimitResponse(status, retryAfter) {
  if (status === 429 || (status === 503 && retryAfter)) return new RateLimitError(retryAfter);
}

function createTransferScheduler() {
  let downloadTail = Promise.resolve();
  let encodeTail = Promise.resolve();
  let retryAt = 0;

  return async function schedule(network, signal, detail, produce) {
    const previous = downloadTail;
    let releaseDownload;
    const turn = new Promise((resolve) => { releaseDownload = resolve; });
    downloadTail = previous.then(() => turn);

    const finishLocally = (encode) => {
      signal.throwIfAborted();
      const { promise, resolve, reject } = Promise.withResolvers();
      const cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
      const job = encodeTail.then(() => {
        signal.removeEventListener('abort', cancel);
        signal.throwIfAborted();
        releaseDownload();
        return encode();
      });
      encodeTail = job.then(resolve, reject);
      return promise;
    };

    try {
      await previous;
      let rateLimitRetries = 0;
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        while (retryAt > Date.now()) {
          detail('Waiting for the server’s rate limit to reset…');
          await delay(Math.min(60000, Math.max(1, retryAt - Date.now())), undefined, { signal });
        }
        const limited = new AbortController();
        const attemptSignal = AbortSignal.any([signal, limited.signal]);
        const onLimit = (error) => {
          retryAt = Math.max(retryAt, error.retryAt);
          limited.abort(error);
        };
        const guardedNetwork = {
          async fetch(url, options) {
            attemptSignal.throwIfAborted();
            const response = await network.fetch(url, options);
            const error = rateLimitResponse(response.status, response.headers.get('retry-after'));
            if (error) {
              onLimit(error);
              await response.body?.cancel().catch(() => {});
              throw error;
            }
            return response;
          },
        };
        try {
          return await produce(guardedNetwork, attemptSignal, onLimit, finishLocally);
        } catch (failure) {
          signal.throwIfAborted();
          const error = limited.signal.reason || failure;
          if (error instanceof RateLimitError) {
            onLimit(error);
            if (attempt >= 3 || rateLimitRetries++ >= 1) throw error;
          } else {
            if (!(error instanceof RetryableTransferError) ||
                attempt >= (error instanceof StreamTransferError ? 3 : 1)) throw error;
            detail('Looking for better service…');
            await delay(750, undefined, { signal });
          }
        }
      }
    } finally {
      releaseDownload();
    }
  };
}

module.exports = { createTransferScheduler, rateLimitResponse, RateLimitError, RetryableTransferError, StreamTransferError };
