// Regression tests for the extension. No dependencies: node --test tests/*.test.mjs
// The scripts run in a vm sandbox against small fakes of the DOM and chrome.* APIs.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const EXT = process.env.EXT_DIR || new URL('../screenClick', import.meta.url).pathname;
const read = (p) => readFileSync(`${EXT}/${p}`, 'utf8');
const tick = () => new Promise((r) => setTimeout(r, 5));
const event = () => {
  const fns = [];
  return {
    addListener: (f) => fns.push(f),
    removeListener: (f) => fns.splice(fns.indexOf(f), 1),
    emit: (...a) => fns.map((f) => f(...a)),
  };
};

// ---------- content script ----------

function fakeElement(tag, attrs = {}, props = {}) {
  return {
    nodeType: 1, tagName: tag.toUpperCase(), parentElement: null, isContentEditable: false,
    innerText: '', textContent: '', ...props,
    getAttribute: (n) => attrs[n] ?? null,
    hasAttribute: (n) => n in attrs,
    closest: () => null,
    querySelector: () => null,
    getBoundingClientRect: () => ({ left: 100, top: 200, width: 40, height: 20 }),
  };
}

async function loadContent(target) {
  const sent = [];
  const listeners = {};
  const document = {
    addEventListener: (type, fn) => (listeners[type] ||= []).push(fn),
    createElement: () => ({ style: {}, appendChild() {}, setAttribute() {}, remove() {} }),
    body: { appendChild() {} },
    querySelector: () => null,
    getElementById: () => null,
    elementFromPoint: (x, y) => (x === 120 && y === 210 ? target : fakeElement('body', {}, { innerText: 'whole page' })),
  };
  const window = { location: { href: 'https://example.test/' }, scrollY: 0 };
  window.top = window;
  const chrome = {
    storage: {
      local: { get: async () => ({ isRecording: true, captureTarget: 'process', settings: {} }) },
      onChanged: event(),
    },
    runtime: { onMessage: event(), sendMessage: async (m) => sent.push(m) },
  };
  vm.runInNewContext(read('content/content.js'), { window, document, chrome, console, setTimeout, clearTimeout });
  await tick();
  const fire = async (type, e) => {
    for (const fn of listeners[type] || []) fn({ target, isTrusted: true, ...e });
    await new Promise((r) => setTimeout(r, 220)); // the click ring takes 180ms
  };
  return { sent, fire };
}

for (const [name, attrs] of [
  ['password', { type: 'password' }],
  ['one-time code', { type: 'text', autocomplete: 'one-time-code' }],
]) {
  test(`an unlabelled ${name} field never puts its value in the PDF label`, async () => {
    const el = fakeElement('input', attrs, { value: '' });
    const { sent, fire } = await loadContent(el);
    await fire('focusin', {});
    el.value = 'hunter2secret';
    await fire('focusout', {});
    assert.equal(sent.length, 1);
    assert.match(sent[0].actionLabel, /•/);
    assert.doesNotMatch(JSON.stringify(sent[0]), /hunter2secret/);
  });
}

test('keyboard activation is labelled from the focused button, not the top-left corner', async () => {
  const el = fakeElement('button', {}, { innerText: 'Buy now' });
  const { sent, fire } = await loadContent(el);
  await fire('click', { detail: 0, clientX: 0, clientY: 0, composedPath: () => [el] });
  assert.equal(sent[0].actionLabel, 'Clicked button: Buy now');
});

test('clicks dispatched by page scripts are ignored', async () => {
  const el = fakeElement('button', {}, { innerText: 'Buy now' });
  const { sent, fire } = await loadContent(el);
  await fire('click', { isTrusted: false, detail: 1, clientX: 1, clientY: 1 });
  assert.equal(sent.length, 0);
});

test('page scripts cannot trigger the activation shortcut', () => {
  const listeners = [];
  const sent = [];
  const sandbox = {
    navigator: { platform: 'MacIntel' },
    document: { addEventListener: (_, fn) => listeners.push(fn) },
    chrome: { runtime: { sendMessage: (m) => sent.push(m) } },
  };
  vm.runInNewContext(read('shared/shortcuts.js'), sandbox);
  sandbox.ScreenClickShortcuts.bindActivationShortcut();
  const press = (isTrusted) => listeners[0]({
    isTrusted, metaKey: true, shiftKey: true, key: '1', preventDefault() {}, stopPropagation() {},
  });
  press(false);
  assert.equal(sent.length, 0);
  press(true);
  assert.equal(sent.length, 1);
});

// ---------- service worker ----------

function loadWorker(initial, { download = 'complete' } = {}) {
  const store = structuredClone(initial);
  const offscreen = [];
  const intervals = [];
  const noop = async () => {};
  const onChanged = event();
  const chrome = {
    storage: { local: {
      get: async () => structuredClone(store),
      set: async (p) => Object.assign(store, structuredClone(p)),
      remove: async (k) => { for (const key of [k].flat()) delete store[key]; },
    } },
    runtime: {
      onConnect: event(), onMessage: event(), onInstalled: event(), onStartup: event(),
      getPlatformInfo: noop,
      sendMessage: async (m) => { offscreen.push(m); return { ok: true, url: 'blob:pdf', dataUrl: 'data:,' }; },
    },
    downloads: {
      onChanged,
      download: async () => 7,
      search: async () => [{ id: 7, state: download }],
    },
    tabs: { onActivated: event(), sendMessage: noop, query: async () => [], captureVisibleTab: async () => 'data:,' },
    windows: { get: noop, remove: noop },
    offscreen: { hasDocument: async () => true, closeDocument: noop },
    action: { setBadgeText: noop, setBadgeBackgroundColor: noop, setTitle: noop },
    commands: { onCommand: event() },
  };
  vm.runInNewContext(read('background/service-worker.js'), {
    chrome, console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout,
    setInterval: (fn, ms) => intervals.push(ms), clearInterval() {},
  });
  const send = (msg) => new Promise((resolve) => chrome.runtime.onMessage.emit(msg, {}, resolve));
  return { store, offscreen, intervals, chrome, send };
}

const session = (extra) => ({
  isRecording: true, captureTarget: 'visible', activeTabId: 1, activeWindowId: 1,
  screenshots: [{ id: 'a', dataUrl: 'data:,a' }, { id: 'b', dataUrl: 'data:,b' }],
  ...extra,
});

test('cancelling the Save As dialog keeps every screenshot', async () => {
  const w = loadWorker(session(), { download: 'interrupted' });
  const res = await w.send({ type: 'STOP_AND_SAVE', filename: 'x' });
  assert.equal(res.ok, false);
  assert.equal(w.store.screenshots.length, 2);
  assert.equal(w.store.isRecording, true);
  assert.equal(w.store.exportPending, undefined);
});

test('a completed download clears the session', async () => {
  const w = loadWorker(session());
  assert.equal((await w.send({ type: 'STOP_AND_SAVE', filename: 'x' })).ok, true);
  assert.equal(w.store.screenshots.length, 0);
  assert.equal(w.store.isRecording, false);
});

test('screenshots go to the PDF builder one per message (64 MiB limit)', async () => {
  const w = loadWorker(session());
  await w.send({ type: 'STOP_AND_SAVE', filename: 'x' });
  assert.equal(w.offscreen.filter((m) => m.type === 'PDF_ADD_SHOT').length, 2);
  assert.ok(w.offscreen.every((m) => !m.screenshots));
});

test('stopping screen sharing keeps the session so it can be saved', async () => {
  const w = loadWorker(session({ captureTarget: 'screen' }));
  await w.send({ type: 'SCREEN_STREAM_ENDED' });
  assert.equal(w.store.isRecording, true);
  assert.equal(w.store.screenshots.length, 2);
});

test('switching tabs moves the captured URL to the new tab', async () => {
  const w = loadWorker(session());
  w.chrome.tabs.onActivated.emit({ tabId: 2, windowId: 1 });
  await tick();
  assert.equal(w.store.activeTabId, 2);
});

test('timer intervals over 30s keep the worker alive', async () => {
  const w = loadWorker(session({ settings: { triggers: { timer: true }, timerInterval: 40000 } }));
  await tick();
  assert.ok(w.intervals.includes(40000));
  assert.ok(w.intervals.some((ms) => ms < 30000));
});

test('closing the popup on its filename step unblocks capture', async () => {
  const w = loadWorker(session({ exportPending: true }));
  const port = { name: 'screenclick-export', onDisconnect: event() };
  w.chrome.runtime.onConnect.emit(port);
  port.onDisconnect.emit();
  await tick();
  assert.equal(w.store.exportPending, undefined);
});

test('Cancel pressed while the PDF is saving does not re-open capture', async () => {
  const w = loadWorker(session(), { download: 'in_progress' });
  w.send({ type: 'STOP_AND_SAVE', filename: 'x' }); // never completes
  await tick();
  await w.send({ type: 'CANCEL_EXPORT' });
  assert.equal(w.store.exportPending, true);
});
