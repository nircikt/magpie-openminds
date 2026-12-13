// Windows uses user-scoped DPAPI; POSIX uses the session writer's mode 0600.
// Credentials travel over stdin, never command arguments, diagnostics or logs.
import { spawn } from 'node:child_process';
import { join } from 'node:path';

const INPUT_LIMIT = 1024 * 1024;
const OUTPUT_LIMIT = 2 * 1024 * 1024;
const aborted = () => Object.assign(new Error('Session protection cancelled'), { name: 'AbortError', code: 'ABORT_ERR' });
function check(signal) { if (signal?.aborted) throw aborted(); }
export async function protectSessionText(text, { platform = process.platform, runner = runPowerShell, signal } = {}) {
  check(signal);
  if (platform !== 'win32') return text;
  const result = await runner('Protect', text, signal);
  check(signal);
  return result;
}
export async function unprotectSessionText(text, { platform = process.platform, runner = runPowerShell, signal } = {}) {
  check(signal);
  if (platform !== 'win32' || !text.startsWith('dpapi:v1:')) return text;
  const result = await runner('Unprotect', text.slice(9), signal);
  check(signal);
  return result;
}
function runPowerShell(operation, input, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(aborted());
    const inputLimit = operation === 'Protect' ? INPUT_LIMIT : OUTPUT_LIMIT;
    if (typeof input !== 'string' || Buffer.byteLength(input, 'utf8') > inputLimit) return reject(new Error('Session protection input exceeded limit'));
    // Set both console streams explicitly: Windows PowerShell normally uses OEM encoding.
    const script = `$ErrorActionPreference='Stop'; [Console]::InputEncoding=New-Object Text.UTF8Encoding($false); [Console]::OutputEncoding=New-Object Text.UTF8Encoding($false); Add-Type -AssemblyName System.Security; $s=[Console]::In.ReadToEnd(); if($args[0] -eq 'Protect'){ $b=[Text.Encoding]::UTF8.GetBytes($s); $p=[Security.Cryptography.ProtectedData]::Protect($b,$null,'CurrentUser'); [Console]::Out.Write([Convert]::ToBase64String($p)) } else { $p=[Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($s),$null,'CurrentUser'); [Console]::Out.Write([Text.Encoding]::UTF8.GetString($p)) }`;
    const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const child = spawn(executable, ['-NoProfile', '-NonInteractive', '-Command', `& { ${script} } '${operation}'`], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = [];
    let size = 0, stderrSize = 0, settled = false;
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(Buffer.concat(chunks, size).toString('utf8'));
    };
    const stop = error => { child.kill(); finish(error); };
    const abort = () => stop(aborted());
    const timer = setTimeout(() => stop(new Error('Session protection timed out')), 15000);
    signal?.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', chunk => {
      if (settled) return;
      size += chunk.length;
      if (size > OUTPUT_LIMIT) stop(new Error('Session protection output exceeded limit'));
      else chunks.push(chunk); // decode once, so split UTF-8 code points stay intact
    });
    child.stderr.on('data', chunk => {
      if (settled) return;
      stderrSize += chunk.length;
      // Never retain or propagate PowerShell diagnostics: they may contain input values.
      if (stderrSize > 64 * 1024) stop(new Error('Session protection diagnostic output exceeded limit'));
    });
    child.on('error', () => finish(new Error('Windows session protection is unavailable')));
    child.on('close', code => finish(signal?.aborted ? aborted() : code === 0 ? null : new Error('Windows session protection failed')));
    child.stdin.on('error', () => { if (!settled) stop(new Error('Windows session protection input failed')); });
    if (signal?.aborted) abort();
    else child.stdin.end(input, 'utf8');
  });
}
