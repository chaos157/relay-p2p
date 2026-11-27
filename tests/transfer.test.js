import { describe, expect, test } from 'bun:test';
import { PART_SIZE, PartReceiver, planParts, sendFiles } from '../docs/transfer.js';

function bytes(length, seed = 7) {
  const out = new Uint8Array(length);
  let x = seed;
  for (let i = 0; i < length; i += 1) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    out[i] = x & 0xff;
  }
  return out;
}

function memorySink(store, { fail = false } = {}) {
  return async (meta) => {
    if (fail) throw new Error('no space left');
    const parts = [];
    const record = { meta, parts, closed: false, aborted: false };
    store.push(record);
    return {
      label: 'memory',
      write(chunk) {
        parts.push(chunk.slice());
      },
      async close() {
        record.closed = true;
      },
      async abort() {
        record.aborted = true;
      },
    };
  };
}

function join(parts) {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function loopback(store, { approve = true } = {}) {
  const receiver = new PartReceiver({ openSink: memorySink(store) });
  const sendPart = async (blob, metadata, { onProgress } = {}) => {
    if (approve === false) throw new Error('rejected');
    const approved = await receiver.approve(metadata);
    if (!approved) throw new Error('rejected');
    const data = new Uint8Array(await blob.arrayBuffer());
    onProgress?.(0.5);
    receiver.accept(data, metadata);
    onProgress?.(1);
  };
  return { receiver, sendPart };
}

describe('planParts', () => {
  test('plans a single empty part for a zero-byte file', () => {
    expect(planParts(0)).toEqual([{ index: 0, start: 0, end: 0, total: 1 }]);
  });

  test('covers the exact file boundaries', () => {
    expect(planParts(1)).toEqual([{ index: 0, start: 0, end: 1, total: 1 }]);
    expect(planParts(PART_SIZE)).toEqual([{ index: 0, start: 0, end: PART_SIZE, total: 1 }]);

    const two = planParts(PART_SIZE + 1);
    expect(two.length).toBe(2);
    expect(two[0]).toEqual({ index: 0, start: 0, end: PART_SIZE, total: 2 });
    expect(two[1]).toEqual({ index: 1, start: PART_SIZE, end: PART_SIZE + 1, total: 2 });

    const ranges = planParts(1000, 300);
    expect(ranges.map((range) => [range.start, range.end])).toEqual([
      [0, 300],
      [300, 600],
      [600, 900],
      [900, 1000],
    ]);
  });

  test('never leaves gaps for negative or invalid sizes', () => {
    expect(planParts(-5)).toEqual([{ index: 0, start: 0, end: 0, total: 1 }]);
    expect(planParts(Number.NaN)).toEqual([{ index: 0, start: 0, end: 0, total: 1 }]);
  });
});

describe('streaming files', () => {
  test('sends empty, tiny, exact-part and multi-part files byte for byte', async () => {
    const store = [];
    const { receiver, sendPart } = loopback(store);
    const sources = [
      { name: 'empty.bin', data: new Uint8Array(0) },
      { name: 'one.bin', data: bytes(1) },
      { name: 'exact.bin', data: bytes(PART_SIZE, 3) },
      { name: 'odd.bin', data: bytes(PART_SIZE + 1234, 11) },
    ];

    await sendFiles({ files: sources.map((s) => new File([s.data], s.name)), sendPart });
    await receiver.queue;

    expect(store.length).toBe(4);
    for (let index = 0; index < sources.length; index += 1) {
      expect(store[index].meta.name).toBe(sources[index].name);
      expect(store[index].closed).toBe(true);
      expect(Buffer.compare(Buffer.from(join(store[index].parts)), Buffer.from(sources[index].data))).toBe(0);
    }
  });

  test('reports monotonic progress ending at the file size', async () => {
    const store = [];
    const { receiver, sendPart } = loopback(store);
    const data = bytes(PART_SIZE + 5000, 5);
    const progress = [];

    await sendFiles({
      files: [new File([data], 'progress.bin')],
      sendPart,
      onProgress: (event) => progress.push(event.sent),
    });
    await receiver.queue;

    expect(progress.length).toBeGreaterThan(2);
    expect(progress.at(-1)).toBe(data.byteLength);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
  });

  test('queues several files and delivers them in order', async () => {
    const store = [];
    const { receiver, sendPart } = loopback(store);
    const files = [1, 2, 3].map((n) => new File([bytes(1000 * n, n)], `file-${n}.bin`));

    await sendFiles({ files, sendPart });
    await receiver.queue;

    expect(store.map((entry) => entry.meta.name)).toEqual(['file-1.bin', 'file-2.bin', 'file-3.bin']);
  });

  test('stops after cancellation and reports it once', async () => {
    const store = [];
    const { receiver, sendPart } = loopback(store);
    const failures = [];
    let cancelled = false;

    await sendFiles({
      files: [new File([bytes(PART_SIZE * 3, 9)], 'big.bin')],
      sendPart: async (blob, metadata, options) => {
        await sendPart(blob, metadata, options);
        cancelled = true;
      },
      shouldStop: () => cancelled,
      onFileError: (event) => failures.push(event),
    });
    await receiver.queue;

    expect(failures.length).toBe(1);
    expect(failures[0].cancelled).toBe(true);
    expect(store.length).toBe(1);
  });

  test('surfaces a rejected part as a failed file', async () => {
    const failures = [];
    await sendFiles({
      files: [new File([bytes(10)], 'no-space.bin')],
      sendPart: async () => {
        throw new Error('rejected');
      },
      onFileError: (event) => failures.push(event),
    });

    expect(failures.length).toBe(1);
    expect(failures[0].cancelled).toBe(false);
    expect(failures[0].error.message).toBe('rejected');
  });
});

describe('receiving', () => {
  test('rejects parts for a file it never opened', async () => {
    const store = [];
    const receiver = new PartReceiver({ openSink: memorySink(store) });
    expect(await receiver.approve({ id: 'x', part: 1, total: 2, size: 20 })).toBe(false);
    receiver.accept(bytes(10), { id: 'x', part: 1, total: 2 });
    await receiver.queue;
    expect(store.length).toBe(0);
  });

  test('rejects all parts when the destination cannot be opened', async () => {
    const store = [];
    const errors = [];
    const receiver = new PartReceiver({
      openSink: memorySink(store, { fail: true }),
      onFileError: (event) => errors.push(event),
    });

    expect(await receiver.approve({ id: 'a', name: 'x.bin', part: 0, total: 2, size: 10 })).toBe(false);
    expect(await receiver.approve({ id: 'a', name: 'x.bin', part: 1, total: 2, size: 10 })).toBe(false);
    expect(errors.length).toBe(1);
    expect(store.length).toBe(0);
  });

  test('ignores malformed metadata', async () => {
    const store = [];
    const receiver = new PartReceiver({ openSink: memorySink(store) });
    expect(await receiver.approve(null)).toBe(false);
    expect(await receiver.approve({ id: 'b', part: -1, total: 2 })).toBe(false);
    expect(await receiver.approve({ id: 'b', part: 0 })).toBe(false);
    expect(store.length).toBe(0);
  });

  test('closes the sink on the last part and aborts on destroy', async () => {
    const store = [];
    const receiver = new PartReceiver({ openSink: memorySink(store) });
    await receiver.approve({ id: 'c', name: 'c.bin', part: 0, total: 2, size: 10, start: 0, bytes: 5 });
    receiver.accept(bytes(5), { id: 'c', part: 0, total: 2, start: 0, bytes: 5 });
    await receiver.queue;
    expect(store[0].closed).toBe(false);

    await receiver.approve({ id: 'd', name: 'd.bin', part: 0, total: 1, size: 5, start: 0, bytes: 5 });
    await receiver.destroy();
    expect(store[1].aborted).toBe(true);
  });
});
