import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { spawn, spawnSync } from 'child_process';
import { prepareRunnableCode } from './codeHarness.js';

const MAX_SESSIONS = 20;
const IDLE_TIMEOUT_MS = 60 * 1000;       // 60 seconds idle timeout
const MAX_LIFETIME_MS = 120 * 1000;      // 2 minutes max runtime
const MAX_OUTPUT_BYTES = 64 * 1024;      // 64 KB output cap per session
const COMPLETED_TTL_MS = 60 * 1000;      // Retain exited session for 60s for final poll

const sessions = new Map();

/**
 * Detects whether a non-interactive execution failed because the program expected stdin input.
 */
export function detectNeedsInput(language = '', stderr = '', stdin = '') {
  const err = String(stderr || '');
  const lang = String(language || '').toLowerCase();
  if (!err) return false;

  if (lang === 'python' || lang === 'py') {
    return /EOFError:\s*EOF when reading a line/i.test(err) || /EOFError/i.test(err);
  }
  if (lang === 'java') {
    return /java\.util\.NoSuchElementException/i.test(err) || /No line found/i.test(err);
  }
  if (lang === 'javascript' || lang === 'js') {
    return /EAGAIN|EOF|Cannot read propert/i.test(err) && String(stdin || '').length === 0;
  }
  return false;
}

/**
 * Returns a friendly hint explaining why input is missing.
 */
export function getNeedsInputHint(language = '') {
  const lang = String(language || '').toLowerCase();
  if (lang === 'python' || lang === 'py') {
    return 'Your Python program called input() / int(input()) but reached End-Of-File (no input provided). Enter values line-by-line in the STDIN panel (just like OneCompiler), or switch to Interactive Mode to type inputs live.';
  }
  if (lang === 'java') {
    return 'Your Java program tried to read from Scanner/System.in but no input was left. Provide values in the STDIN panel or switch to Interactive Mode.';
  }
  return 'Your program waited for standard input (stdin). Enter values in the STDIN panel or switch to Interactive Mode.';
}

/**
 * Ensures prompts like printf("Enter n: ") or cout << "Enter n: " flush immediately in piped interactive mode.
 * Only modifies the temporary compiled copy — never alters saved student code.
 */
function prepareInteractiveSource(language, code) {
  const lang = String(language || '').toLowerCase();
  if (lang === 'c') {
    const mainMatch = /(\b(?:int|void)\s+main\s*\([^)]*\)\s*\{)/.exec(code);
    if (mainMatch) {
      const injected = code.replace(mainMatch[1], `${mainMatch[1]}\n    setvbuf(stdout, NULL, _IONBF, 0);`);
      return /#\s*include\s*<stdio\.h>/.test(injected) ? injected : `#include <stdio.h>\n${injected}`;
    }
  }
  if (lang === 'cpp' || lang === 'c++') {
    const mainMatch = /(\b(?:int|void)\s+main\s*\([^)]*\)\s*\{)/.exec(code);
    if (mainMatch) {
      const injected = code.replace(
        mainMatch[1],
        `${mainMatch[1]}\n    std::cout << std::unitbuf; setvbuf(stdout, NULL, _IONBF, 0);`
      );
      let out = injected;
      if (!/#\s*include\s*<cstdio>/.test(out) && !/#\s*include\s*<stdio\.h>/.test(out)) {
        out = `#include <cstdio>\n${out}`;
      }
      if (!/#\s*include\s*<iostream>/.test(out)) {
        out = `#include <iostream>\n${out}`;
      }
      return out;
    }
  }
  return code;
}

function cleanupFiles(session) {
  if (!session) return;
  try {
    if (session.srcFile && fs.existsSync(session.srcFile)) fs.unlinkSync(session.srcFile);
    if (session.exeFile && fs.existsSync(session.exeFile)) fs.unlinkSync(session.exeFile);
    if (session.javaDir && fs.existsSync(session.javaDir)) fs.rmSync(session.javaDir, { recursive: true, force: true });
  } catch (e) {}
  session.srcFile = null;
  session.exeFile = null;
  session.javaDir = null;
}

function killSessionProcess(session) {
  if (!session) return;
  clearTimeout(session.idleTimer);
  clearTimeout(session.maxTimer);
  try {
    if (session.child && !session.child.killed) {
      session.child.kill('SIGKILL');
    }
  } catch (e) {
    try {
      session.child?.kill();
    } catch (_) {}
  }
  cleanupFiles(session);
}

function scheduleEviction(session) {
  clearTimeout(session.evictTimer);
  session.evictTimer = setTimeout(() => {
    sessions.delete(session.id);
  }, COMPLETED_TTL_MS);
  if (typeof session.evictTimer.unref === 'function') session.evictTimer.unref();
}

function pushChunk(session, type, text) {
  if (!text) return;
  if (session.totalBytes >= MAX_OUTPUT_BYTES && type !== 'stdin') {
    if (!session.truncated) {
      session.truncated = true;
      session.chunks.push({ type: 'stderr', text: '\n[Output truncated: exceeded 64 KB limit]\n' });
    }
    return;
  }
  const chunkStr = String(text);
  session.totalBytes += Buffer.byteLength(chunkStr, 'utf8');
  session.chunks.push({ type, text: chunkStr });
  session.lastActivityAt = Date.now();
}

function resetIdleTimer(session) {
  clearTimeout(session.idleTimer);
  if (session.status !== 'running') return;
  session.idleTimer = setTimeout(() => {
    if (session.status === 'running') {
      session.status = 'timeout';
      pushChunk(session, 'stderr', '\n[Session timed out after 60s of inactivity]\n');
      killSessionProcess(session);
      session.duration = ((Date.now() - session.startTime) / 1000).toFixed(2);
      scheduleEviction(session);
    }
  }, IDLE_TIMEOUT_MS);
}

function pruneOldSessions() {
  if (sessions.size < MAX_SESSIONS) return true;
  // First remove already exited sessions
  for (const [id, s] of sessions.entries()) {
    if (s.status !== 'running') {
      clearTimeout(s.evictTimer);
      sessions.delete(id);
    }
    if (sessions.size < MAX_SESSIONS) return true;
  }
  // If still full, evict oldest idle session
  let oldest = null;
  for (const s of sessions.values()) {
    if (!oldest || s.lastActivityAt < oldest.lastActivityAt) oldest = s;
  }
  if (oldest && Date.now() - oldest.lastActivityAt > 15000) {
    oldest.status = 'stopped';
    killSessionProcess(oldest);
    sessions.delete(oldest.id);
    return true;
  }
  return false;
}

/**
 * Starts an interactive program session.
 */
export async function startInteractiveSession({
  language = 'python',
  code = '',
  getPythonCommand,
  getCppCompilerCommand,
  getCCompilerCommand,
  getJavaCommand,
  getJavacCommand,
  ensureJdkProvisioned
}) {
  if (!code || !code.trim()) {
    return { ok: false, httpStatus: 400, status: 'Runtime Error', stderr: 'Code content is required.' };
  }

  if (!pruneOldSessions()) {
    return {
      ok: false,
      httpStatus: 429,
      status: 'System Error',
      stderr: 'Too many active interactive sessions. Please wait a moment and try again.'
    };
  }

  const startTime = Date.now();
  const tmpId = `int_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const tmpDir = os.tmpdir();
  const lang = String(language || 'python').toLowerCase();

  // Only pass through harness if code lacks direct entry point / I/O statements
  const hasInteractiveIO = /\binput\s*\(|\bscanf\s*\(|\bcin\s*>>|\bgetline\s*\(|\bScanner\b|\bBufferedReader\b|\breadline\b/.test(code);
  const prepared = hasInteractiveIO ? { code, className: null } : prepareRunnableCode({ language: lang, code, stdin: '' });
  const baseCode = prepared.code || code;
  const runnableCode = prepareInteractiveSource(lang, baseCode);

  let srcFile = null;
  let exeFile = null;
  let javaDir = null;
  let compileCmd = null;
  let compileArgs = [];
  let runCmd = null;
  let runArgs = [];
  const spawnEnv = { ...process.env };

  try {
    if (lang === 'python' || lang === 'py') {
      srcFile = path.join(tmpDir, `${tmpId}.py`);
      fs.writeFileSync(srcFile, runnableCode, 'utf8');
      runCmd = getPythonCommand();
      runArgs = ['-u', srcFile]; // Unbuffered stdout/stderr for real-time prompts!
      spawnEnv.PYTHONUNBUFFERED = '1';
      spawnEnv.PYTHONIOENCODING = 'utf-8';
    } else if (lang === 'javascript' || lang === 'js') {
      srcFile = path.join(tmpDir, `${tmpId}.js`);
      fs.writeFileSync(srcFile, runnableCode, 'utf8');
      runCmd = 'node';
      runArgs = [srcFile];
    } else if (lang === 'cpp' || lang === 'c++') {
      srcFile = path.join(tmpDir, `${tmpId}.cpp`);
      exeFile = os.platform() === 'win32' ? path.join(tmpDir, `${tmpId}.exe`) : path.join(tmpDir, tmpId);
      fs.writeFileSync(srcFile, runnableCode, 'utf8');
      compileCmd = getCppCompilerCommand();
      compileArgs = [srcFile, '-O2', '-o', exeFile];
      runCmd = exeFile;
      runArgs = [];
    } else if (lang === 'c') {
      srcFile = path.join(tmpDir, `${tmpId}.c`);
      exeFile = os.platform() === 'win32' ? path.join(tmpDir, `${tmpId}.exe`) : path.join(tmpDir, tmpId);
      fs.writeFileSync(srcFile, runnableCode, 'utf8');
      compileCmd = getCCompilerCommand();
      compileArgs = [srcFile, '-O2', '-o', exeFile];
      runCmd = exeFile;
      runArgs = [];
    } else if (lang === 'java') {
      if (os.platform() !== 'win32' && getJavacCommand() === 'javac' && ensureJdkProvisioned) {
        await ensureJdkProvisioned();
      }
      const match = runnableCode.match(/class\s+([A-Za-z0-9_]+)/);
      const className = prepared.className || (match ? match[1] : 'Solution');
      javaDir = path.join(tmpDir, tmpId);
      fs.mkdirSync(javaDir, { recursive: true });
      srcFile = path.join(javaDir, `${className}.java`);
      fs.writeFileSync(srcFile, runnableCode, 'utf8');
      compileCmd = getJavacCommand();
      compileArgs = [srcFile];
      runCmd = getJavaCommand();
      runArgs = ['-cp', javaDir, className];
    } else {
      return {
        ok: false,
        httpStatus: 400,
        status: 'Runtime Error',
        stderr: `Interactive execution is not supported for language '${language}'.`
      };
    }

    // Compile step (if needed)
    if (compileCmd) {
      const cRes = spawnSync(compileCmd, compileArgs, { encoding: 'utf8', timeout: 12000 });
      if (cRes.error) {
        cleanupFiles({ srcFile, exeFile, javaDir });
        return {
          ok: false,
          httpStatus: 200,
          status: 'Compiler Unavailable',
          stderr: `Execution Provider Error: Compiler '${compileCmd}' is unavailable (${cRes.error.message || cRes.error.code})`
        };
      }
      if (cRes.status !== 0) {
        cleanupFiles({ srcFile, exeFile, javaDir });
        return {
          ok: false,
          httpStatus: 200,
          status: 'Compile Error',
          stderr: (cRes.stderr || cRes.stdout || 'Compilation failed').trim()
        };
      }
      if (os.platform() !== 'win32' && exeFile && fs.existsSync(exeFile)) {
        try {
          fs.chmodSync(exeFile, 0o755);
        } catch (e) {}
      }
    }

    // Spawn interactive child process
    const sessionId = `sess_${crypto.randomBytes(8).toString('hex')}`;
    const child = spawn(runCmd, runArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: spawnEnv
    });

    const session = {
      id: sessionId,
      language: lang,
      child,
      srcFile,
      exeFile,
      javaDir,
      chunks: [],
      totalBytes: 0,
      truncated: false,
      status: 'running',
      exitCode: null,
      startTime,
      lastActivityAt: Date.now(),
      duration: '0.00',
      idleTimer: null,
      maxTimer: null,
      evictTimer: null
    };

    sessions.set(sessionId, session);

    child.stdout.on('data', (d) => {
      pushChunk(session, 'stdout', d.toString());
      resetIdleTimer(session);
    });

    child.stderr.on('data', (d) => {
      pushChunk(session, 'stderr', d.toString());
      resetIdleTimer(session);
    });

    child.on('error', (err) => {
      if (session.status === 'running') {
        session.status = 'Runtime Error';
        pushChunk(session, 'stderr', `\nExecution error: ${err.message}\n`);
        session.duration = ((Date.now() - session.startTime) / 1000).toFixed(2);
        killSessionProcess(session);
        scheduleEviction(session);
      }
    });

    child.on('close', (exitCode, signal) => {
      clearTimeout(session.idleTimer);
      clearTimeout(session.maxTimer);
      session.exitCode = exitCode;
      session.duration = ((Date.now() - session.startTime) / 1000).toFixed(2);
      if (session.status === 'running') {
        if (signal === 'SIGTERM' || signal === 'SIGKILL') {
          session.status = 'stopped';
        } else {
          session.status = exitCode === 0 ? 'Accepted' : 'Runtime Error';
        }
      }
      cleanupFiles(session);
      scheduleEviction(session);
    });

    resetIdleTimer(session);
    session.maxTimer = setTimeout(() => {
      if (session.status === 'running') {
        session.status = 'timeout';
        pushChunk(session, 'stderr', '\n[Session reached maximum 2-minute execution limit]\n');
        killSessionProcess(session);
        session.duration = ((Date.now() - session.startTime) / 1000).toFixed(2);
        scheduleEviction(session);
      }
    }, MAX_LIFETIME_MS);

    return {
      ok: true,
      sessionId,
      status: 'running',
      language: lang
    };
  } catch (err) {
    cleanupFiles({ srcFile, exeFile, javaDir });
    return {
      ok: false,
      httpStatus: 500,
      status: 'Runtime Error',
      stderr: err.message || 'Failed to start interactive session'
    };
  }
}

export function pollInteractiveSession(sessionId, cursor = 0) {
  const session = sessions.get(sessionId);
  if (!session) {
    return null;
  }
  const safeCursor = Math.max(0, Math.min(Number(cursor) || 0, session.chunks.length));
  const newChunks = session.chunks.slice(safeCursor);
  return {
    sessionId: session.id,
    status: session.status,
    exitCode: session.exitCode,
    chunks: newChunks,
    nextCursor: session.chunks.length,
    time: session.status === 'running' ? ((Date.now() - session.startTime) / 1000).toFixed(2) : session.duration
  };
}

export function sendInteractiveInput(sessionId, input = '') {
  const session = sessions.get(sessionId);
  if (!session) {
    return { ok: false, httpStatus: 404, error: 'Interactive session not found or expired' };
  }
  if (session.status !== 'running' || !session.child?.stdin || session.child.stdin.destroyed) {
    return { ok: false, httpStatus: 409, error: 'Process is no longer accepting input' };
  }
  try {
    const line = String(input ?? '');
    const payload = line.endsWith('\n') ? line : `${line}\n`;
    session.child.stdin.write(payload);
    pushChunk(session, 'stdin', payload);
    resetIdleTimer(session);
    return { ok: true };
  } catch (err) {
    return { ok: false, httpStatus: 500, error: 'Failed to write to stdin: ' + err.message };
  }
}

export function stopInteractiveSession(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) {
    return { ok: false, httpStatus: 404, error: 'Interactive session not found' };
  }
  if (session.status === 'running') {
    session.status = 'stopped';
    session.duration = ((Date.now() - session.startTime) / 1000).toFixed(2);
    pushChunk(session, 'stderr', '\n[Execution stopped by user]\n');
    killSessionProcess(session);
    scheduleEviction(session);
  }
  return { ok: true, status: session.status };
}
