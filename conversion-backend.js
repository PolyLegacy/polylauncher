'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const { waitForGameWindow } = require('./launch-window');

// Optional setup pacing. Set enabled to false for the original, immediate UI.
// These timings only hold messages on screen; native conversion stays full speed.
const SETUP_PRESENTATION = {
  enabled: true,
  stageDurationMs: 1000,    // Minimum visible time for each reading/converting/saving stage.
  finishedDurationMs: 750  // Time to show "Map ready! Starting Bloxtopia."
};

const protocol = 'polylegacy-native-conversion-v1';
const stages = new Set(['clothes-read', 'clothes-convert', 'clothes-save', 'map-read', 'map-convert', 'map-save']);

function clientBrand(executable) {
  const name = path.basename(executable).toLowerCase();
  if (name === 'bloxtopia.exe') return 'BT';
  if (name === 'superium.exe') return 'SP';
  return 'PT';
}

function fileHash(filename) {
  if (fs.statSync(filename).size > 64 * 1024 * 1024) throw new Error('Oversized native conversion component.');
  return crypto.createHash('sha256').update(fs.readFileSync(filename)).digest('hex');
}

// A normal/original Bloxtopia client must never receive private preparation flags.
function supportsConversion(executable) {
  try {
    const folder = path.dirname(executable);
    const manifestPath = path.join(folder, 'polylegacy-conversion.json');
    if (fs.statSync(manifestPath).size > 4096) return false;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    return manifest.protocol === protocol && manifest.exeSHA256 === fileHash(executable) &&
      manifest.adapterSHA256 === fileHash(path.join(folder, 'PolyLegacyAdapter.dll'));
  } catch { return false; }
}

function stopLaunchedGame(child, { spawnProcess = spawn, platform = process.platform } = {}) {
  if (!child || child.exitCode != null || child.signalCode != null) return;
  const fallback = () => { try { child.kill(); } catch {} };
  if (!Number.isInteger(child.pid)) { fallback(); return; }
  if (platform === 'win32') {
    try {
      const killer = spawnProcess('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', shell: false });
      killer.once('error', fallback);
      killer.unref?.();
    } catch { fallback(); }
    return;
  }
  try { process.kill(-child.pid); } catch { fallback(); }
}

function prepareNative(executable, args, { signal, onProgress = () => {}, spawnProcess = spawn, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { resolve({ cancelled: true }); return; }
    const child = spawnProcess(executable, [...args, '-polylegacy-prepare-only'], {
      cwd: path.dirname(executable), shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
    });
    let pending = '', errorMessage = '', ready = false, cancelled = false, settled = false, killTimer;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout); clearTimeout(killTimer);
      signal?.removeEventListener('abort', cancel);
      if (error) reject(error); else resolve(result);
    };
    const cancel = () => {
      cancelled = true;
      // Native checks stdin between parts/faces and before committing files.
      if (child.stdin.writable) child.stdin.end('cancel\n');
      killTimer = setTimeout(() => child.kill(), 2000);
      killTimer.unref();
    };
    const fail = message => {
      errorMessage = message;
      child.kill(); // stop only the preparation process we created, never a running game
    };
    const timeout = setTimeout(() => fail('Conversion timed out. No game was started.'), timeoutMs);
    timeout.unref();
    child.stdin.on('error', () => {}); // exit/cancel may close the native input first
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      pending += chunk;
      let newline;
      while ((newline = pending.indexOf('\n')) !== -1) {
        if (newline > 16384) { fail('Invalid conversion response.'); return; }
        const line = pending.slice(0, newline); pending = pending.slice(newline + 1);
        let message;
        try { message = JSON.parse(line); } catch { fail('Malformed conversion response.'); return; }
        if (message.event === 'progress') {
          if (!stages.has(message.stage) || !(message.percent === null ||
              (Number.isInteger(message.percent) && message.percent >= 0 && message.percent <= 100))) {
            fail('Invalid conversion progress.'); return;
          }
          try {
            onProgress({ stage: message.stage, percent: message.percent, detail: String(message.detail || '').slice(0, 1024) });
          } catch (error) { fail(error.message || 'Cannot open conversion window.'); return; }
        } else if (message.event === 'error') errorMessage = String(message.message || 'Conversion failed.').slice(0, 2000);
        else if (message.event === 'ready') ready = true;
        else if (message.event === 'cancelled') cancelled = true;
        else if (message.event !== 'cache-hit') { fail('Unknown conversion response.'); return; }
      }
      if (pending.length > 16384) fail('Invalid conversion response.');
    });
    let stderr = '';
    child.stderr.on('data', bytes => { stderr = (stderr + bytes.toString()).slice(-2000); });
    child.on('error', error => finish(error));
    child.on('close', code => {
      if (cancelled || signal?.aborted) finish(null, { cancelled: true });
      else if (code !== 0 || !ready || errorMessage || pending.trim()) finish(new Error(errorMessage || stderr || 'Conversion stopped before it was ready. No game was started.'));
      else finish(null, { cancelled: false });
    });
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}

function waitForPresentation(milliseconds, signal) {
  return new Promise(resolve => {
    if (signal?.aborted || milliseconds <= 0) { resolve(); return; }
    const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', finish); resolve(); };
    const timer = setTimeout(finish, milliseconds);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

function presentationTiming(settings) {
  const duration = value => Number.isFinite(value) ? Math.max(0, Math.min(60000, value)) : 0;
  return { enabled: settings?.enabled === true, stageDurationMs: duration(settings?.stageDurationMs),
    finishedDurationMs: duration(settings?.finishedDurationMs) };
}

// Keep real stage boundaries, but coalesce percentages within each queued stage.
// A fast conversion can finish while its messages are still being presented.
function createProgressPresentation({ show, visible = async () => {}, signal, settings, wait = waitForPresentation, onError = () => {} }) {
  const timing = presentationTiming(settings);
  const abort = new AbortController();
  const queue = [];
  let current = null, running = false, pump = Promise.resolve(), failure = null;
  const stop = () => { abort.abort(); queue.length = 0; };
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();

  async function present() {
    while (queue.length && !abort.signal.aborted) {
      current = queue.shift();
      show(current);
      await visible();
      if (abort.signal.aborted) break;
      await wait(timing.stageDurationMs, abort.signal);
    }
  }
  function start() {
    if (running || !queue.length || abort.signal.aborted) return;
    running = true;
    pump = present().catch(error => { failure = error; stop(); onError(error); })
      .finally(() => { running = false; start(); });
  }
  return {
    push(state) {
      if (abort.signal.aborted) return;
      if (!timing.enabled) { show(state); return; }
      if (!queue.length && current?.stage === state.stage) {
        current = state; show(state); return;
      }
      if (queue.at(-1)?.stage === state.stage) queue[queue.length - 1] = state;
      else queue.push(state);
      start();
    },
    async drain() { do { await pump; } while (running || queue.length); if (failure) throw failure; },
    stop,
    dispose() { stop(); signal?.removeEventListener('abort', stop); }
  };
}

function createConversionController({ app, BrowserWindow, ipcMain, getParent, directory = __dirname, runNative = prepareNative,
  presentation = SETUP_PRESENTATION, presentationWait = waitForPresentation, spawnGame = spawn,
  waitForWindow = waitForGameWindow, launchTimeoutMs = 90000, stopGame = stopLaunchedGame }) {
  const timing = presentationTiming(presentation);
  const page = pathToFileURL(path.join(directory, 'convert.html')).href;
  const jobs = new Map();
  let active = null;
  let previewJob = null;

  function jobFor(event) {
    const job = jobs.get(event.sender.id);
    if (!job || event.sender !== job.window?.webContents || event.sender.getURL() !== page ||
        (event.senderFrame && event.senderFrame !== event.sender.mainFrame)) throw new Error('Conversion request denied.');
    return job;
  }
  ipcMain.handle('conversion-state', event => jobFor(event).state);
  ipcMain.handle('conversion-cancel', event => {
    const job = jobFor(event);
    job.cancelRequested = true;
    job.abort.abort(); job.window?.close();
    return { cancelled: true };
  });
  ipcMain.handle('conversion-presented', (event, sequence) => {
    const job = jobFor(event);
    if (job.state.stage === 'ready' && sequence === job.state.sequence) job.presented?.();
  });
  app.on('before-quit', () => { active?.abort.abort(); previewJob?.abort.abort(); });

  function publish(job, status) {
    job.state = { ...status, brand: job.brand, phase: job.phase, launchStarted: job.launchStarted,
      sequence: job.state.sequence + 1 };
    if (!job.window || job.window.isDestroyed()) {
      const parent = getParent();
      job.visible = new Promise(resolve => {
        // Do not get stuck if a renderer never paints. Loading failures are
        // still handled separately below; cancellation also releases this wait.
        const timer = setTimeout(resolve, 2000);
        job.resolveVisible = () => { clearTimeout(timer); resolve(); };
      });
      job.window = new BrowserWindow({
        width: 550, height: 300, frame: false, resizable: false, fullscreenable: false, maximizable: false,
        show: false, backgroundColor: '#101010', icon: path.join(directory, 'icon.ico'), ...(parent ? { parent, modal: true } : {}),
        webPreferences: { preload: path.join(directory, 'conversion-preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
      });
      job.window.setMenuBarVisibility(false);
      jobs.set(job.window.webContents.id, job);
      // This page can report progress/cancel only. It has no filesystem bridge.
      job.window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      job.window.webContents.on('will-navigate', event => event.preventDefault());
      job.window.once('ready-to-show', () => {
        if (!job.abort.signal.aborted && !job.window.isDestroyed()) job.window.show();
        job.resolveVisible();
      });
      job.window.once('closed', () => {
        jobs.delete(job.contentsId);
        if (!job.internalClose) job.abort.abort();
        job.resolveVisible();
        job.presented?.();
      });
      job.contentsId = job.window.webContents.id;
      job.window.loadFile(path.join(directory, 'convert.html')).catch(error => {
        job.windowError = error;
        job.abort.abort();
        job.resolveVisible();
      });
    }
    if (!job.window.isDestroyed()) job.window.webContents.send('conversion-progress', job.state);
  }

  async function run(executable, args, { conversion = true, launch = false, logPath = null } = {}) {
      if (active) return { success: false, busy: true };
      const job = { abort: new AbortController(), window: null, internalClose: false, state: { sequence: 0 },
        brand: clientBrand(executable), phase: conversion ? 'conversion' : 'launch', launchStarted: false };
      job.abort.signal.addEventListener('abort', () => job.resolveVisible?.(), { once: true });
      const presenter = createProgressPresentation({
        settings: timing, signal: job.abort.signal, wait: presentationWait,
        show: state => publish(job, { ...state, working: true }),
        visible: () => job.visible || Promise.resolve(),
        onError: error => { job.windowError = error; job.abort.abort(); }
      });
      active = job;
      try {
        const result = conversion
          ? await runNative(executable, args, { signal: job.abort.signal, onProgress: state => presenter.push(state) })
          : { cancelled: false };
        if (job.windowError) throw job.windowError;
        if (result.cancelled || job.abort.signal.aborted) return { success: false, cancelled: true };
        await presenter.drain();
        if (job.windowError) throw job.windowError;
        if (job.abort.signal.aborted) return { success: false, cancelled: true };
        if (conversion && job.window && !job.window.isDestroyed()) {
          // Completion is only shown after native success and any queued stages.
          await new Promise(resolve => {
            const timeout = setTimeout(resolve, 2000);
            job.presented = () => { clearTimeout(timeout); resolve(); };
            publish(job, { stage: 'ready', percent: 100, working: false });
          });
          if (timing.enabled) await presentationWait(timing.finishedDurationMs, job.abort.signal);
        }
        if (launch && !job.abort.signal.aborted) {
          job.phase = 'launch';
          publish(job, { stage: 'launch-preparing', percent: null, working: true });
          await job.visible;
          if (job.windowError) throw job.windowError;
          if (job.abort.signal.aborted) return { success: false, cancelled: true };
          publish(job, { stage: 'launch-starting', percent: null, working: true });
          const child = spawnGame(executable, args, {
            cwd: path.dirname(executable), detached: true, stdio: 'ignore', windowsHide: false, shell: false
          });
          job.launchStarted = true;
          const stopOnCancel = () => { if (job.cancelRequested) stopGame(child); };
          job.abort.signal.addEventListener('abort', stopOnCancel, { once: true });
          const onSpawn = () => {
            if (!job.abort.signal.aborted) publish(job, { stage: 'launch-waiting', percent: null, working: true });
          };
          child.once('spawn', onSpawn);
          let observed;
          try {
            const waiting = waitForWindow(child, { signal: job.abort.signal, timeoutMs: launchTimeoutMs });
            child.unref();
            observed = await waiting;
          } finally {
            child.removeListener('spawn', onSpawn);
            job.abort.signal.removeEventListener('abort', stopOnCancel);
          }
          if (job.abort.signal.aborted || observed.status === 'cancelled') return { success: false, cancelled: true };
          if (observed.status !== 'window') {
            publish(job, { stage: 'launch-notice', percent: null, working: false,
              message: observed.status === 'timeout'
                ? 'No game window detected yet. Check the taskbar or client log. Closing this panel will not stop the game.'
                : 'The game process started, but its window could not be checked. Check the taskbar or client log. Closing this panel will not stop the game.',
              logPath });
            return { success: true, displayed: true, windowDetected: false };
          }
          publish(job, { stage: 'launched', percent: null, working: false });
        }
        return { success: !job.abort.signal.aborted, cancelled: job.abort.signal.aborted };
      } catch (error) {
        presenter.stop(); // Errors are immediate; never replay stale success stages.
        if (job.windowError) return { success: false, error: `Cannot load conversion window: ${job.windowError.message}`, displayed: false };
        if (job.abort.signal.aborted) return { success: false, cancelled: true };
        try {
          publish(job, { stage: 'error', percent: null, working: false, message: error.message, logPath });
          return { success: false, error: error.message, displayed: true };
        } catch {
          return { success: false, error: error.message, displayed: false };
        }
      } finally {
        presenter.dispose();
        job.resolveVisible?.();
        active = null;
        if (!['error', 'launch-notice'].includes(job.state.stage) && job.window && !job.window.isDestroyed()) {
          job.internalClose = true; job.window.close();
        }
      }
  }
  async function preview() {
    if (active) return { success: false, busy: true };
    if (previewJob?.window && !previewJob.window.isDestroyed()) {
      previewJob.window.focus();
      return { success: true };
    }
    const job = { abort: new AbortController(), window: null, internalClose: false, state: { sequence: 0 },
      brand: 'PT', phase: 'launch', launchStarted: false };
    previewJob = job;
    job.abort.signal.addEventListener('abort', () => job.resolveVisible?.(), { once: true });
    try {
      publish(job, { stage: 'launch-preparing', percent: null, working: true, preview: true });
      job.window.once('closed', () => { if (previewJob === job) previewJob = null; });
      await job.visible;
      if (job.windowError) throw job.windowError;
      if (job.abort.signal.aborted) return { success: false, cancelled: true };
      return { success: true };
    } catch (error) {
      if (job.window && !job.window.isDestroyed()) job.window.close();
      if (previewJob === job) previewJob = null;
      throw error;
    }
  }
  return {
    supports: supportsConversion,
    preview,
    prepare: (executable, args) => run(executable, args),
    launch: (executable, args, options = {}) => run(executable, args, { conversion: false, ...options, launch: true })
  };
}

module.exports = { supportsConversion, prepareNative, createConversionController, createProgressPresentation, waitForPresentation };
