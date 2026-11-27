import { joinRoom } from 'https://esm.run/trystero@0.27.0';
import { PartReceiver, sendFiles, formatBytes, formatSpeed } from './transfer.js';

const $ = (selector) => document.querySelector(selector);

const APP_ID = 'chaos157/relay-p2p';
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const els = {
  netPill: $('#netPill'),
  home: $('#screen-home'),
  room: $('#screen-room'),
  createBtn: $('#createBtn'),
  joinForm: $('#joinForm'),
  codeInput: $('#codeInput'),
  homeError: $('#homeError'),
  roomCode: $('#roomCode'),
  statusPill: $('#statusPill'),
  copyLinkBtn: $('#copyLinkBtn'),
  leaveBtn: $('#leaveBtn'),
  waitingPanel: $('#waitingPanel'),
  waitingTitle: $('#waitingTitle'),
  waitingText: $('#waitingText'),
  transferPanel: $('#transferPanel'),
  dropzone: $('#dropzone'),
  browseBtn: $('#browseBtn'),
  fileInput: $('#fileInput'),
  sendList: $('#sendList'),
  recvList: $('#recvList'),
  sendSpeed: $('#sendSpeed'),
  recvSpeed: $('#recvSpeed'),
  stopBtn: $('#stopBtn'),
  saveTarget: $('#saveTarget'),
  pickFolderBtn: $('#pickFolderBtn'),
  toast: $('#toast'),
};

const state = {
  code: null,
  room: null,
  action: null,
  peerId: null,
  connected: false,
  queue: [],
  sending: false,
  abort: null,
  saveDir: null,
  sendingRows: new Map(),
  receivingRows: new Map(),
  toastTimer: null,
  receiver: null,
};

/* ------------------------------------------------------------------ UI bits */

function setNet(text, tone) {
  els.netPill.textContent = text;
  els.netPill.className = `net-pill ${tone || ''}`.trim();
}

function setStatus(text, tone = 'waiting') {
  els.statusPill.textContent = text;
  els.statusPill.className = `pill ${tone}`;
}

function toast(message, duration = 4200) {
  els.toast.textContent = message;
  els.toast.classList.remove('hidden');
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => els.toast.classList.add('hidden'), duration);
}

function showScreen(name) {
  els.home.classList.toggle('hidden', name !== 'home');
  els.room.classList.toggle('hidden', name !== 'room');
}

function showTransfer(on) {
  els.transferPanel.classList.toggle('hidden', !on);
  els.waitingPanel.classList.toggle('hidden', on);
  els.dropzone.classList.toggle('disabled', !on);
}

function homeError(message) {
  els.homeError.textContent = message || '';
}

function inviteLink() {
  return `${location.origin}${location.pathname}?room=${state.code || ''}`;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {}
    area.remove();
    return ok;
  }
}

function normalizeCode(value) {
  return String(value || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 8);
}

function makeCode(length = 6) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let code = '';
  for (const byte of bytes) code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  return code;
}

/* --------------------------------------------------------------- pairing */

async function enterRoom(code) {
  const clean = normalizeCode(code);
  if (clean.length < 4) {
    homeError('Enter the full code from the other device.');
    return;
  }
  if (state.room) {
    try {
      await state.room.leave();
    } catch {}
    state.room = null;
  }

  state.code = clean;
  state.connected = false;
  state.peerId = null;
  homeError('');
  showScreen('room');
  showTransfer(false);
  els.roomCode.textContent = clean;
  els.waitingTitle.textContent = 'Looking for the other device';
  els.waitingText.innerHTML =
    `Open <span class="mono">${inviteLink()}</span> on your phone or PC, or enter the code ` +
    `<strong class="mono">${clean}</strong> there.`;
  setStatus('Looking for a device', 'waiting');
  setNet('pairing…', 'waiting');
  history.replaceState(null, '', `${location.pathname}?room=${clean}`);

  try {
    const room = joinRoom(
      {
        appId: APP_ID,
        password: `relay-v1:${clean}`,
        maxUsers: 2,
        maxReceiveBytes: 128 * 1024 * 1024,
      },
      clean,
    );
    state.room = room;

    const action = room.makeAction('file');
    state.action = action;
    action.onReceive(({ metadata }) => state.receiver.approve(metadata));
    action.onReceiveProgress((value, { metadata }) => state.receiver.progress(value, metadata));
    action.onMessage((bytes, { metadata }) => state.receiver.accept(bytes, metadata));

    room.onPeerJoin((context) => onPeerJoin(context), { replay: true });
    room.onPeerLeave(() => onPeerLeave());
    room.onError((error) => onRoomError(error));
  } catch (error) {
    console.error('could not join the room', error);
    homeError(error?.message || 'Could not open the pairing room.');
    showScreen('home');
  }
}

function onPeerJoin({ peerId }) {
  state.peerId = peerId;
  state.connected = true;
  showTransfer(true);
  setStatus('Connected', 'ok');
  setNet('peer-to-peer', 'online');
  describeTransport();
  toast('Connected — files travel directly between the two devices.');
}

function onPeerLeave() {
  state.connected = false;
  state.peerId = null;
  try {
    state.abort?.abort();
  } catch {}
  state.queue.length = 0;
  showTransfer(false);
  setStatus('Device disconnected', 'warn');
  setNet('waiting', 'offline');
  els.waitingTitle.textContent = 'The other device left';
  els.waitingText.innerHTML =
    `Keep this page open and rejoin from the other device with the code ` +
    `<strong class="mono">${state.code}</strong>.`;
}

function onRoomError(error) {
  const messages = {
    'room-full': 'That session already has two devices. Start a new session instead.',
    'peer-connect-failed':
      'The devices found each other, but a direct connection could not be opened. A strict network may block peer-to-peer — try another Wi-Fi or a phone hotspot.',
    'relay-failed': 'Could not reach the pairing relays. Check your internet connection and reload.',
    'decrypt-failed': 'That code could not unlock the session. Check the code and try again.',
  };
  const text = messages[error?.code];
  if (text) toast(text, 7000);
  if (error?.code === 'peer-connect-failed') setStatus('Direct connection blocked', 'error');
  console.warn('room error', error?.code, error?.message);
}

async function describeTransport() {
  try {
    const peer = state.room?.getPeers?.()[state.peerId];
    const connection = peer?.connection;
    if (!connection || typeof connection.getStats !== 'function') return;
    const stats = await connection.getStats();
    let pair = null;
    const candidates = new Map();
    stats.forEach((report) => {
      if (report.type === 'local-candidate') candidates.set(report.id, report);
      if (
        report.type === 'candidate-pair' &&
        (report.selected || (report.state === 'succeeded' && report.nominated !== false))
      ) {
        pair = report;
      }
    });
    const local = pair && candidates.get(pair.localCandidateId);
    if (!local) return;
    const kind =
      local.candidateType === 'relay' ? 'relayed' : local.candidateType === 'srflx' ? 'direct' : 'same network';
    const protocol = local.protocol ? ` · ${local.protocol.toUpperCase()}` : '';
    setStatus(`Connected · ${kind}${protocol}`, 'ok');
  } catch {}
}

/* ---------------------------------------------------------------- sinks */

function supportsFolderPicker() {
  return typeof window.showDirectoryPicker === 'function';
}

async function initServiceWorker() {
  if (!('serviceWorker' in navigator)) return null;
  try {
    await navigator.serviceWorker.register('./sw.js', { scope: './' });
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 2500);
        navigator.serviceWorker.addEventListener(
          'controllerchange',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
    return navigator.serviceWorker.controller;
  } catch (error) {
    console.warn('service worker unavailable', error);
    return null;
  }
}

function updateSaveLabel() {
  if (state.saveDir) {
    els.saveTarget.textContent = `Folder · ${state.saveDir.name}`;
    return;
  }
  if (navigator.serviceWorker?.controller) {
    els.saveTarget.textContent = 'Downloads · streamed to disk';
    return;
  }
  els.saveTarget.textContent = supportsFolderPicker()
    ? 'Choose a folder for big files'
    : 'Browser download · held in memory';
}

async function pickFolder() {
  if (!supportsFolderPicker()) {
    toast('This browser cannot pick a folder. Files will stream to Downloads instead.');
    return;
  }
  try {
    state.saveDir = await window.showDirectoryPicker({ mode: 'readwrite' });
    updateSaveLabel();
    toast(`Incoming files will be saved inside “${state.saveDir.name}”.`);
  } catch (error) {
    if (error?.name !== 'AbortError') toast(error?.message || 'Could not open that folder.');
  }
}

async function uniqueFileName(directory, name) {
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : '';
  for (let index = 0; index < 500; index += 1) {
    const candidate = index === 0 ? name : `${base} (${index})${extension}`;
    try {
      await directory.getFileHandle(candidate);
    } catch {
      return candidate;
    }
  }
  return `${base}-${Date.now()}${extension}`;
}

async function openSink(meta) {
  if (state.saveDir) return folderSink(state.saveDir, meta);
  if (navigator.serviceWorker?.controller) {
    try {
      return await streamSink(meta);
    } catch (error) {
      console.warn('stream sink failed, falling back', error);
      toast(error?.message || 'Could not start a streamed download.');
    }
  }
  return memorySink(meta);
}

async function folderSink(directory, meta) {
  const name = await uniqueFileName(directory, meta.name);
  const handle = await directory.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  return {
    label: `Folder · ${name}`,
    write: (bytes) => writable.write(bytes),
    close: () => writable.close(),
    abort: (error) => writable.abort(error),
  };
}

function streamSink(meta) {
  const controller = navigator.serviceWorker.controller;
  if (!controller) return Promise.reject(new Error('Downloads are not ready yet. Reload and retry.'));

  return new Promise((resolve, reject) => {
    const id = (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}${Math.random()}`).replace(
      /[^a-z0-9]/gi,
      '',
    );
    const channel = new MessageChannel();
    let credits = 0;
    let wake = null;
    let finished = false;

    channel.port1.onmessage = (event) => {
      if (event.data?.type === 'pull') {
        credits = Math.min(credits + 4, 32);
        if (wake) {
          const resume = wake;
          wake = null;
          resume();
        }
      }
    };

    try {
      controller.postMessage(
        { type: 'stream-init', id, filename: meta.name, size: meta.size, mime: meta.mime },
        [channel.port2],
      );
    } catch (error) {
      reject(error);
      return;
    }

    const link = document.createElement('a');
    link.href = `./__download/${id}`;
    link.download = meta.name;
    link.rel = 'noopener';
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    link.remove();

    resolve({
      label: 'Downloads',
      async write(bytes) {
        if (finished) return;
        if (credits <= 0) {
          await new Promise((resume, fail) => {
            const timer = setTimeout(() => {
              wake = null;
              fail(
                new Error(
                  'The browser blocked the download. Allow automatic downloads for this site, then retry.',
                ),
              );
            }, 12000);
            wake = () => {
              clearTimeout(timer);
              resume();
            };
          });
        }
        credits -= 1;
        const copy = bytes.slice();
        channel.port1.postMessage({ type: 'chunk', chunk: copy }, [copy.buffer]);
      },
      async close() {
        finished = true;
        try {
          channel.port1.postMessage({ type: 'end' });
        } catch {}
        channel.port1.close();
      },
      async abort() {
        finished = true;
        try {
          channel.port1.postMessage({ type: 'abort' });
        } catch {}
        channel.port1.close();
      },
    });
  });
}

function memorySink(meta) {
  const parts = [];
  let total = 0;
  let warned = false;
  return {
    label: 'Browser download',
    write(bytes) {
      parts.push(bytes.slice());
      total += bytes.byteLength;
      if (!warned && total > 512 * 1024 * 1024) {
        warned = true;
        toast(
          'This large file is being held in memory because streaming downloads are unavailable. It may fail on this browser.',
        );
      }
    },
    async close() {
      const blob = new Blob(parts, { type: meta.mime || 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = meta.name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    },
    async abort() {
      parts.length = 0;
    },
  };
}

/* ------------------------------------------------------------------ rows */

function createRow({ name, size, direction, id, target }) {
  const row = document.createElement('div');
  row.className = 'row';

  const top = document.createElement('div');
  top.className = 'row-top';
  const nameEl = document.createElement('span');
  nameEl.className = 'row-name';
  nameEl.textContent = name;
  nameEl.title = name;
  const metaEl = document.createElement('span');
  metaEl.className = 'row-meta';
  metaEl.textContent = formatBytes(size);
  top.append(nameEl, metaEl);

  const bar = document.createElement('div');
  bar.className = 'bar';
  const fill = document.createElement('i');
  bar.append(fill);

  const foot = document.createElement('div');
  foot.className = 'row-foot';
  const statusEl = document.createElement('span');
  statusEl.className = 'row-status';
  statusEl.textContent =
    direction === 'send' ? 'Starting…' : target ? `Saving to ${target}` : 'Receiving…';
  const speedEl = document.createElement('span');
  speedEl.className = 'row-speed';
  foot.append(statusEl, speedEl);

  row.append(top, bar, foot);

  return {
    row,
    fill,
    metaEl,
    statusEl,
    speedEl,
    direction,
    id,
    size,
    bytes: 0,
    speed: 0,
    active: true,
    lastAt: performance.now(),
    lastBytes: 0,
  };
}

function trackProgress(item, bytes) {
  const now = performance.now();
  const seconds = (now - item.lastAt) / 1000;
  item.bytes = bytes;
  item.metaEl.textContent = `${formatBytes(bytes)} / ${formatBytes(item.size)}`;
  item.fill.style.width = `${item.size ? Math.min(100, (bytes / item.size) * 100) : 100}%`;
  if (seconds >= 0.25) {
    item.speed = Math.max(0, (bytes - item.lastBytes) / seconds);
    item.lastAt = now;
    item.lastBytes = bytes;
    item.speedEl.textContent = formatSpeed(item.speed);
  }
}

function finishRow(item, status, tone) {
  item.active = false;
  item.speed = 0;
  item.speedEl.textContent = '';
  item.fill.style.width = '100%';
  item.statusEl.textContent = status;
  item.statusEl.className = `row-status ${tone || ''}`.trim();
  updatePaneSpeed();
}

function updatePaneSpeed() {
  const total = (map) => {
    let sum = 0;
    for (const item of map.values()) if (item.active) sum += item.speed;
    return sum;
  };
  els.sendSpeed.textContent = formatSpeed(total(state.sendingRows));
  els.recvSpeed.textContent = formatSpeed(total(state.receivingRows));
  const busy = [...state.sendingRows.values()].some((item) => item.active);
  els.stopBtn.classList.toggle('hidden', !busy);
}

/* ------------------------------------------------------------------ send */

async function handleFiles(fileList) {
  const files = Array.from(fileList || []).filter(Boolean);
  if (!files.length) return;
  if (!state.connected || !state.action) {
    toast('Pair the other device first — then drop files.');
    return;
  }
  state.queue.push(...files);
  pumpQueue();
}

async function pumpQueue() {
  if (state.sending) return;
  state.sending = true;
  try {
    while (state.queue.length && state.connected) {
      const batch = state.queue.splice(0, state.queue.length);
      state.abort = new AbortController();
      await sendFiles({
        files: batch,
        sendPart: (blob, metadata, options) =>
          state.action.send(blob, {
            target: state.peerId,
            metadata,
            signal: options.signal,
            onProgress: options.onProgress,
          }),
        getSignal: () => state.abort.signal,
        shouldStop: () => !state.connected || state.abort.signal.aborted,
        onFileStart: onSendStart,
        onProgress: onSendProgress,
        onFileEnd: onSendEnd,
        onFileError: onSendError,
      });
    }
  } finally {
    state.sending = false;
    updatePaneSpeed();
    if (!state.connected) state.queue.length = 0;
  }
}

function onSendStart(meta) {
  const item = createRow({ ...meta, direction: 'send' });
  state.sendingRows.set(meta.id, item);
  els.sendList.prepend(item.row);
  updatePaneSpeed();
}

function onSendProgress({ id, sent, size }) {
  const item = state.sendingRows.get(id);
  if (!item) return;
  item.size = size;
  trackProgress(item, sent);
  updatePaneSpeed();
}

function onSendEnd({ id, size }) {
  const item = state.sendingRows.get(id);
  if (!item) return;
  item.size = size;
  finishRow(item, 'Sent', 'ok');
}

function onSendError({ id, error, cancelled }) {
  const item = state.sendingRows.get(id);
  if (item) finishRow(item, cancelled ? 'Cancelled' : 'Failed', cancelled ? 'warn' : 'err');
  if (!cancelled) toast(error?.message || 'A file could not be sent.');
}

/* --------------------------------------------------------------- receive */

function onReceiveStart(meta) {
  const placeholder = els.recvList.querySelector('.empty');
  if (placeholder) placeholder.remove();
  const item = createRow({ ...meta, direction: 'receive' });
  state.receivingRows.set(meta.id, item);
  els.recvList.prepend(item.row);
  updatePaneSpeed();
}

function onReceiveProgress({ id, received, size }) {
  const item = state.receivingRows.get(id);
  if (!item) return;
  item.size = size;
  trackProgress(item, received);
  updatePaneSpeed();
}

function onReceiveEnd({ id, received, target }) {
  const item = state.receivingRows.get(id);
  if (!item) return;
  item.size = received;
  finishRow(item, target ? `Saved · ${target}` : 'Saved', 'ok');
}

function onReceiveError({ id, error }) {
  const item = state.receivingRows.get(id);
  if (item) finishRow(item, 'Could not save', 'err');
  toast(error?.message || 'A received file could not be saved.');
}

/* ------------------------------------------------------------- lifecycle */

function createSession() {
  const code = makeCode();
  enterRoom(code);
}

function joinSession(rawCode) {
  const code = normalizeCode(rawCode);
  if (code.length < 4) {
    homeError('Enter the full code from the other device.');
    return;
  }
  enterRoom(code);
}

async function leaveSession() {
  try {
    state.abort?.abort();
  } catch {}
  state.connected = false;
  try {
    await state.room?.leave();
  } catch {}
  state.room = null;
  state.action = null;
  state.code = null;
  history.replaceState(null, '', location.pathname);
  location.reload();
}

function wireEvents() {
  els.createBtn.addEventListener('click', createSession);
  els.joinForm.addEventListener('submit', (event) => {
    event.preventDefault();
    joinSession(els.codeInput.value);
  });

  els.copyLinkBtn.addEventListener('click', async () => {
    const ok = await copyText(inviteLink());
    toast(ok ? 'Invite link copied.' : `Copy this link: ${inviteLink()}`);
  });

  els.leaveBtn.addEventListener('click', leaveSession);
  els.pickFolderBtn.addEventListener('click', pickFolder);
  els.stopBtn.addEventListener('click', () => {
    state.queue.length = 0;
    try {
      state.abort?.abort();
    } catch {}
    toast('Stopping the transfer…');
  });

  const openPicker = () => {
    if (!state.connected) {
      toast('Pair the other device first.');
      return;
    }
    els.fileInput.click();
  };
  els.browseBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    openPicker();
  });
  els.dropzone.addEventListener('click', openPicker);
  els.dropzone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openPicker();
    }
  });

  els.fileInput.addEventListener('change', () => {
    handleFiles(els.fileInput.files);
    els.fileInput.value = '';
  });

  const highlight = (on) => els.dropzone.classList.toggle('over', on);
  for (const type of ['dragenter', 'dragover']) {
    window.addEventListener(type, (event) => {
      if (!event.dataTransfer) return;
      event.preventDefault();
      highlight(true);
    });
  }
  for (const type of ['dragleave', 'drop']) {
    window.addEventListener(type, (event) => {
      event.preventDefault();
      if (type === 'dragleave' && event.relatedTarget) return;
      highlight(false);
    });
  }
  window.addEventListener('drop', (event) => {
    if (event.dataTransfer?.files?.length) handleFiles(event.dataTransfer.files);
  });

  window.addEventListener('beforeunload', () => {
    try {
      state.room?.leave();
    } catch {}
  });
}

function boot() {
  state.receiver = new PartReceiver({
    openSink,
    onFileStart: onReceiveStart,
    onProgress: onReceiveProgress,
    onFileEnd: onReceiveEnd,
    onFileError: onReceiveError,
  });

  wireEvents();
  els.pickFolderBtn.classList.toggle('hidden', !supportsFolderPicker());
  updateSaveLabel();
  initServiceWorker().then(() => updateSaveLabel());

  setStatus('Waiting for a device', 'waiting');
  setNet('ready', '');

  const fromLink = normalizeCode(new URLSearchParams(location.search).get('room'));
  if (fromLink) {
    els.codeInput.value = fromLink;
    enterRoom(fromLink);
  }
}

boot();
