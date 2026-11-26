'use strict';

const path = require('path');
const { spawn } = require('child_process');

// Observe only the process just launched, without changing focus, privileges,
// registry or firewall settings. Refresh avoids .NET's cached window handle.
const WINDOW_PROBE = String.raw`
$ErrorActionPreference = 'Stop'
$launchProcessId = [int]$env:POLYLEGACY_LAUNCH_PID
$launchTimeoutMs = [int]$env:POLYLEGACY_LAUNCH_TIMEOUT_MS
$launchClock = [Diagnostics.Stopwatch]::StartNew()
try {
  $launchProcess = [Diagnostics.Process]::GetProcessById($launchProcessId)
  while ($launchClock.ElapsedMilliseconds -lt $launchTimeoutMs) {
    $launchProcess.Refresh()
    if ($launchProcess.HasExited) { Write-Output 'exited'; exit 2 }
    if ($launchProcess.MainWindowHandle -ne [IntPtr]::Zero) {
      Write-Output 'window-ready'; exit 0
    }
    Start-Sleep -Milliseconds 200
  }
  Write-Output 'timeout'; exit 3
} catch { Write-Output 'unavailable'; exit 4 }
`;

// Window detected != map/session fully loaded. Cancellation kills only this
// function's hidden observer, never the game or unrelated processes.
function waitForGameWindow(child, { signal, timeoutMs = 90000, spawnProcess = spawn, platform = process.platform } = {}) {
  return new Promise((resolve, reject) => {
    let probe = null, settled = false, timer = null, output = '';
    const duration = Number.isFinite(timeoutMs) ? Math.max(200, Math.min(300000, timeoutMs)) : 90000;
    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      child.removeListener('spawn', observe);
      child.removeListener('error', failed);
      // An immediate cancellation can precede Node's asynchronous spawn error.
      // Leave a harmless sink until that pending event has been delivered.
      if (child.pid == null) child.once('error', () => {});
      child.removeListener('exit', exited);
      if (probe && probe.exitCode == null && !probe.killed) probe.kill();
      if (error) reject(error); else resolve(result);
    }
    const cancel = () => finish(null, { status: 'cancelled' });
    const failed = error => finish(error);
    const exited = (code, exitSignal) => finish(new Error(
      `The game exited before a window appeared (${exitSignal || (code == null ? 'unknown exit code' : `exit code ${code}`)}).`
    ));
    function observe() {
      if (settled || probe) return;
      if (platform !== 'win32' || !Number.isSafeInteger(child.pid) || child.pid <= 0) {
        finish(null, { status: 'unavailable' }); return;
      }
      try {
        const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        probe = spawnProcess(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOW_PROBE], {
          shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, POLYLEGACY_LAUNCH_PID: String(child.pid), POLYLEGACY_LAUNCH_TIMEOUT_MS: String(duration) }
        });
        probe.stdout.setEncoding('utf8');
        probe.stdout.on('data', chunk => { output = (output + chunk).slice(-1024); });
        probe.stderr.resume();
        probe.once('error', () => finish(null, { status: 'unavailable' }));
        probe.once('close', code => {
          const result = output.trim();
          if (code === 0 && result === 'window-ready') finish(null, { status: 'window' });
          else if (code === 2 && result === 'exited') exited(null, null);
          else finish(null, { status: result === 'timeout' ? 'timeout' : 'unavailable' });
        });
        timer = setTimeout(() => finish(null, { status: 'timeout' }), duration + 3000);
      } catch { finish(null, { status: 'unavailable' }); }
    }
    child.once('error', failed);
    child.once('exit', exited);
    child.once('spawn', observe);
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    else if (child.exitCode != null || child.signalCode != null) exited(child.exitCode, child.signalCode);
    else if (child.pid) observe();
  });
}

module.exports = { waitForGameWindow };
