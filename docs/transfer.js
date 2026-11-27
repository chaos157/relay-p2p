/**
 * Relay transfer logic, transport agnostic.
 *
 * Pairing is handled by Trystero's public relays, so files are streamed to the
 * peer as bounded 8 MiB parts. Each part is a separate payload: the receiver
 * writes it to disk before approving the next one, which keeps memory flat no
 * matter how large the file is, and gives natural backpressure.
 */

export const PART_SIZE = 8 * 1024 * 1024;

export class CancelledError extends Error {
  constructor(message = 'Transfer cancelled') {
    super(message);
    this.name = 'CancelledError';
  }
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = n / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

export function formatSpeed(bytesPerSecond) {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '';
  return `${formatBytes(bytesPerSecond)}/s`;
}

export function sanitizeName(name) {
  const raw = String(name || 'file');
  const cleaned = raw
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  return cleaned.slice(0, 180) || 'file';
}

/** Splits a byte count into part ranges. A zero-byte file is one empty part. */
export function planParts(size, partSize = PART_SIZE) {
  const total = Math.max(0, Number(size) || 0);
  if (total === 0) return [{ index: 0, start: 0, end: 0, total: 1 }];
  const count = Math.ceil(total / partSize);
  const parts = [];
  for (let index = 0; index < count; index += 1) {
    parts.push({
      index,
      start: index * partSize,
      end: Math.min((index + 1) * partSize, total),
      total: count,
    });
  }
  return parts;
}

function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

function defaultId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Streams files through `sendPart(blob, metadata, {signal, onProgress})`.
 * `sendPart` is wired to Trystero in the app; tests use a fake transport.
 */
export async function sendFiles({
  files,
  sendPart,
  shouldStop = () => false,
  getSignal = () => undefined,
  onFileStart,
  onProgress,
  onFileEnd,
  onFileError,
  onBatchDone,
  makeId = defaultId,
}) {
  for (const file of files) {
    if (shouldStop()) break;

    const id = makeId();
    const name = file.name || 'file';
    const size = Number(file.size) || 0;
    const mime = file.type || 'application/octet-stream';
    const parts = planParts(size);

    onFileStart?.({ id, name, size, parts: parts.length });

    try {
      for (const part of parts) {
        if (shouldStop()) throw new CancelledError();
        const span = part.end - part.start;
        const blob = file.slice(part.start, part.end);
        await sendPart(
          blob,
          {
            id,
            name,
            size,
            mime,
            start: part.start,
            bytes: span,
            part: part.index,
            total: part.total,
          },
          {
            signal: getSignal(),
            onProgress: (fraction) => {
              const sent = part.start + Math.round(span * clamp01(fraction));
              onProgress?.({ id, name, size, sent, part: part.index });
            },
          },
        );
        onProgress?.({ id, name, size, sent: part.end, part: part.index });
      }
      onFileEnd?.({ id, name, size });
    } catch (error) {
      const cancelled = error instanceof CancelledError || shouldStop();
      onFileError?.({ id, name, size, error, cancelled });
      return;
    }
  }

  onBatchDone?.();
}

function normalizeMeta(metadata) {
  if (!metadata || typeof metadata !== 'object') return null;
  const id = typeof metadata.id === 'string' ? metadata.id : '';
  if (!id) return null;
  const part = Number(metadata.part);
  const total = Number(metadata.total);
  if (!Number.isInteger(part) || !Number.isInteger(total) || part < 0 || total < 1) return null;
  return {
    id,
    name: sanitizeName(metadata.name),
    size: Math.max(0, Number(metadata.size) || 0),
    mime: metadata.mime || 'application/octet-stream',
    start: Math.max(0, Number(metadata.start) || 0),
    bytes: Math.max(0, Number(metadata.bytes) || 0),
    part,
    total,
  };
}

/**
 * Writes incoming parts into sinks opened through `openSink(meta)`.
 * `approve`/`progress`/`accept` are wired to the Trystero action in the app.
 */
export class PartReceiver {
  constructor({ openSink, onFileStart, onProgress, onFileEnd, onFileError }) {
    this.openSink = openSink;
    this.onFileStart = onFileStart;
    this.onProgress = onProgress;
    this.onFileEnd = onFileEnd;
    this.onFileError = onFileError;

    this.files = new Map();
    this.failed = new Set();
    this.queue = Promise.resolve();
    this.destroyed = false;
  }

  /** Called before the sender streams a part; gates on the previous write. */
  async approve(metadata) {
    if (this.destroyed) return false;
    await this.queue;
    if (this.destroyed) return false;

    const meta = normalizeMeta(metadata);
    if (!meta || this.failed.has(meta.id)) return false;

    const existing = this.files.get(meta.id);
    if (existing) return true;
    if (meta.part !== 0) return false;

    let sink;
    try {
      sink = await this.openSink({ name: meta.name, size: meta.size, mime: meta.mime });
    } catch (error) {
      this.failed.add(meta.id);
      this.onFileError?.({ id: meta.id, name: meta.name, size: meta.size, error });
      return false;
    }
    if (this.destroyed) {
      try {
        await sink.abort?.(new Error('Closed'));
      } catch {}
      return false;
    }

    const entry = {
      id: meta.id,
      name: meta.name,
      size: meta.size,
      sink,
      received: 0,
      done: false,
    };
    this.files.set(meta.id, entry);
    this.onFileStart?.({ id: meta.id, name: meta.name, size: meta.size, target: sink.label });
    return true;
  }

  progress(fraction, metadata) {
    const meta = metadata || {};
    const entry = this.files.get(meta.id);
    if (!entry) return;
    const received = Math.min(
      entry.size,
      Math.max(0, Number(meta.start) || 0) + Math.round((Number(meta.bytes) || 0) * clamp01(fraction)),
    );
    if (received > entry.received) {
      entry.received = received;
      this.onProgress?.({ id: entry.id, received, size: entry.size });
    }
  }

  accept(bytes, metadata) {
    const meta = metadata || {};
    const entry = this.files.get(meta.id);
    if (!entry || entry.done) return;

    this.queue = this.queue
      .then(async () => {
        if (this.destroyed || entry.done) return;
        if (bytes && bytes.byteLength) {
          await entry.sink.write(bytes);
          // Progress reports and written bytes describe the same data, so take
          // the highest known offset instead of adding them together.
          const through = (Number(meta.start) || 0) + bytes.byteLength;
          entry.received = Math.min(entry.size, Math.max(entry.received, through));
          this.onProgress?.({ id: entry.id, received: entry.received, size: entry.size });
        }
        if (Number(meta.part) + 1 >= Number(meta.total)) {
          entry.done = true;
          this.files.delete(entry.id);
          await entry.sink.close();
          this.onFileEnd?.({
            id: entry.id,
            name: entry.name,
            size: entry.size,
            received: entry.received,
            target: entry.sink.label,
          });
        }
      })
      .catch(async (error) => {
        entry.done = true;
        this.files.delete(entry.id);
        this.failed.add(entry.id);
        try {
          await entry.sink.abort?.(error);
        } catch {}
        this.onFileError?.({ id: entry.id, name: entry.name, size: entry.size, error });
      });
  }

  async destroy() {
    this.destroyed = true;
    const pending = [...this.files.values()];
    this.files.clear();
    await Promise.all(
      pending.map(async (entry) => {
        try {
          await entry.sink.abort?.(new Error('Connection closed'));
        } catch {}
      }),
    );
  }
}
