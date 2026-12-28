import React, { useState, useRef, useEffect } from 'react';
import {
  Play,
  Square,
  Terminal,
  Loader2,
  Copy,
  Trash2,
  CornerDownLeft,
  Keyboard,
  Clock,
  CheckCircle2,
  XCircle,
  AlertTriangle
} from 'lucide-react';

const CompactStatusBadge = ({ status }) => {
  if (!status) return null;
  const map = {
    Accepted: { cls: 'bg-emerald-500/15 text-emerald-400 border-emerald-500/40', icon: <CheckCircle2 className="w-3 h-3" /> },
    'Wrong Answer': { cls: 'bg-rose-500/15 text-rose-400 border-rose-500/40', icon: <XCircle className="w-3 h-3" /> },
    'Runtime Error': { cls: 'bg-rose-500/15 text-rose-400 border-rose-500/40', icon: <XCircle className="w-3 h-3" /> },
    'Compile Error': { cls: 'bg-amber-500/15 text-amber-400 border-amber-500/40', icon: <AlertTriangle className="w-3 h-3" /> },
    'Time Limit Exceeded': { cls: 'bg-amber-500/15 text-amber-400 border-amber-500/40', icon: <Clock className="w-3 h-3" /> },
    running: { cls: 'bg-sky-500/15 text-sky-400 border-sky-500/40 animate-pulse', icon: <Loader2 className="w-3 h-3 animate-spin" /> },
    stopped: { cls: 'bg-slate-700/60 text-slate-300 border-slate-600', icon: <Square className="w-3 h-3" /> },
    timeout: { cls: 'bg-amber-500/15 text-amber-400 border-amber-500/40', icon: <Clock className="w-3 h-3" /> }
  };
  const info = map[status] || { cls: 'bg-slate-700/60 text-slate-300 border-slate-600', icon: <Terminal className="w-3 h-3" /> };
  const label = status === 'running' ? 'Running' : status === 'stopped' ? 'Stopped' : status === 'timeout' ? 'Timed Out' : status;
  return (
    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold border ${info.cls}`}>
      {info.icon}
      <span>{label}</span>
    </span>
  );
};

async function safeParseJson(res) {
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    const text = await res.text();
    if (!text) throw new Error(`Empty JSON response (HTTP ${res.status})`);
    return JSON.parse(text);
  }
  const text = await res.text();
  throw new Error(text || `Server returned HTTP ${res.status}`);
}

export default function ProgramIOPanel({
  language = 'python',
  code = '',
  stdin = '',
  onStdinChange,
  onRunBatch,
  batchOutput = null,
  isBatchRunning = false,
  height = '420px',
  defaultMode = 'stdin',
  interactiveTrigger = 0,
  onClearBatchOutput
}) {
  const [mode, setMode] = useState(defaultMode); // 'stdin' | 'interactive'
  const [copyDone, setCopyDone] = useState(false);

  // Interactive session state
  const [sessionId, setSessionId] = useState(null);
  const [intStatus, setIntStatus] = useState('idle'); // 'idle' | 'starting' | 'running' | 'Accepted' | 'Runtime Error' | 'Compile Error' | 'stopped' | 'timeout'
  const [intChunks, setIntChunks] = useState([]);
  const [intInput, setIntInput] = useState('');
  const [intTime, setIntTime] = useState(null);
  const [isSendingInput, setIsSendingInput] = useState(false);

  const pollTimerRef = useRef(null);
  const cursorRef = useRef(0);
  const sessionIdRef = useRef(null);
  const termEndRef = useRef(null);
  const inputBoxRef = useRef(null);

  const clearPoll = () => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      clearPoll();
      if (sessionIdRef.current) {
        fetch(`/api/compile/interactive/${sessionIdRef.current}/stop`, { method: 'POST' }).catch(() => {});
      }
    };
  }, []);

  // Auto-scroll interactive terminal
  useEffect(() => {
    if (mode === 'interactive' && termEndRef.current) {
      termEndRef.current.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [intChunks, mode]);

  // Allow parent to trigger interactive run (e.g. from toolbar or EOF hint)
  useEffect(() => {
    if (interactiveTrigger > 0) {
      setMode('interactive');
      handleStartInteractive();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [interactiveTrigger]);

  const stopActiveSession = async (silent = false) => {
    clearPoll();
    const sid = sessionIdRef.current;
    if (!sid) return;
    sessionIdRef.current = null;
    try {
      await fetch(`/api/compile/interactive/${sid}/stop`, { method: 'POST' });
    } catch (e) {}
    if (!silent) {
      setIntStatus('stopped');
      setSessionId(null);
    }
  };

  const handleStartInteractive = async () => {
    if (!code || !code.trim()) return;
    await stopActiveSession(true);
    setMode('interactive');
    setIntChunks([]);
    setIntTime(null);
    setIntInput('');
    setIntStatus('starting');
    cursorRef.current = 0;

    try {
      const res = await fetch('/api/compile/interactive/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ language, code })
      });
      const data = await safeParseJson(res);

      if (!data.ok || !data.sessionId) {
        setIntStatus(data.status || 'Runtime Error');
        setIntChunks([{ type: 'stderr', text: data.stderr || data.error || 'Failed to start program.' }]);
        return;
      }

      sessionIdRef.current = data.sessionId;
      setSessionId(data.sessionId);
      setIntStatus('running');
      setTimeout(() => inputBoxRef.current?.focus(), 80);

      // Start cursor-based polling
      const activeId = data.sessionId;
      const pollOnce = async () => {
        if (sessionIdRef.current !== activeId) return;
        try {
          const pr = await fetch(`/api/compile/interactive/${activeId}?cursor=${cursorRef.current}`);
          if (!pr.ok) {
            if (pr.status === 404) {
              clearPoll();
              setIntStatus('stopped');
              sessionIdRef.current = null;
              setSessionId(null);
            }
            return;
          }
          const pd = await safeParseJson(pr);
          if (Array.isArray(pd.chunks) && pd.chunks.length > 0) {
            setIntChunks(prev => [...prev, ...pd.chunks]);
          }
          if (typeof pd.nextCursor === 'number') {
            cursorRef.current = pd.nextCursor;
          }
          if (pd.time) setIntTime(pd.time);
          if (pd.status && pd.status !== 'running') {
            clearPoll();
            sessionIdRef.current = null;
            setSessionId(null);
            setIntStatus(pd.status);
          }
        } catch (e) {
          // Transient poll error; next tick retries
        }
      };

      pollOnce();
      pollTimerRef.current = setInterval(pollOnce, 140);
    } catch (err) {
      setIntStatus('Runtime Error');
      setIntChunks([{ type: 'stderr', text: err.message }]);
    }
  };

  const handleSendInput = async (e) => {
    if (e) e.preventDefault();
    const sid = sessionIdRef.current;
    if (!sid || intStatus !== 'running' || isSendingInput) return;
    const valueToSend = intInput;
    setIntInput('');
    setIsSendingInput(true);
    try {
      const res = await fetch(`/api/compile/interactive/${sid}/input`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: valueToSend })
      });
      await safeParseJson(res);
      inputBoxRef.current?.focus();
    } catch (err) {
      setIntChunks(prev => [...prev, { type: 'stderr', text: `\n[Input error: ${err.message}]\n` }]);
    } finally {
      setIsSendingInput(false);
    }
  };

  const handleCopy = (text) => {
    if (!text) return;
    try {
      navigator.clipboard.writeText(text);
      setCopyDone(true);
      setTimeout(() => setCopyDone(false), 1500);
    } catch (e) {}
  };

  const batchOutputText = batchOutput ? `${batchOutput.stdout || ''}${batchOutput.stderr ? (batchOutput.stdout ? '\n' : '') + batchOutput.stderr : ''}` : '';

  return (
    <div
      className="flex flex-col rounded-2xl overflow-hidden border border-slate-700/80 bg-[#141720] shadow-md text-xs font-mono"
      style={{ height }}
    >
      {/* Top Header with OneCompiler-style Mode Switcher */}
      <div className="flex items-center justify-between px-3 py-2 bg-[#1c202c] border-b border-slate-800 shrink-0 gap-2">
        <div className="flex items-center gap-1 bg-slate-900 p-0.5 rounded-lg border border-slate-800">
          <button
            type="button"
            onClick={() => setMode('stdin')}
            className={`px-2.5 py-1 rounded text-[11px] font-bold transition flex items-center gap-1 ${
              mode === 'stdin'
                ? 'bg-indigo-600 text-white shadow-xs'
                : 'text-slate-400 hover:text-slate-200'
            }`}
            title="Enter all inputs upfront (OneCompiler STDIN box)"
          >
            <Keyboard className="w-3 h-3" />
            <span>STDIN</span>
          </button>
          <button
            type="button"
            onClick={() => setMode('interactive')}
            className={`px-2.5 py-1 rounded text-[11px] font-bold transition flex items-center gap-1 ${
              mode === 'interactive'
                ? 'bg-emerald-600 text-white shadow-xs'
                : 'text-slate-400 hover:text-slate-200'
            }`}
            title="Type input live when the program runs input(), cin, scanf, or Scanner"
          >
            <Terminal className="w-3 h-3" />
            <span>Interactive</span>
            {intStatus === 'running' && (
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-200 animate-ping" />
            )}
          </button>
        </div>

        {/* Action Button */}
        {mode === 'stdin' ? (
          <button
            type="button"
            onClick={() => onRunBatch?.(stdin)}
            disabled={isBatchRunning || !code.trim()}
            className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-[11px] flex items-center gap-1 transition disabled:opacity-50"
            title="Run code using the STDIN input below"
          >
            {isBatchRunning ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
            <span>{isBatchRunning ? 'Running...' : 'Run'}</span>
          </button>
        ) : intStatus === 'running' || intStatus === 'starting' ? (
          <button
            type="button"
            onClick={() => stopActiveSession(false)}
            className="px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-bold text-[11px] flex items-center gap-1 transition"
          >
            <Square className="w-3 h-3" />
            <span>Stop</span>
          </button>
        ) : (
          <button
            type="button"
            onClick={handleStartInteractive}
            disabled={!code.trim()}
            className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-[11px] flex items-center gap-1 transition disabled:opacity-50"
            title="Start interactive terminal to type inputs as your program asks"
          >
            <Play className="w-3 h-3" />
            <span>Run Live</span>
          </button>
        )}
      </div>

      {/* ── MODE 1: BATCH STDIN + OUTPUT (Exact OneCompiler Layout) ────────── */}
      {mode === 'stdin' && (
        <div className="flex-1 flex flex-col min-h-0">
          {/* INPUT (STDIN) BOX */}
          <div className="flex flex-col border-b border-slate-800 shrink-0" style={{ height: '42%' }}>
            <div className="flex items-center justify-between px-3 py-1.5 bg-slate-900/70 border-b border-slate-800/80">
              <span className="text-[10px] font-bold uppercase tracking-wider text-indigo-300 flex items-center gap-1.5">
                <span>Input (STDIN)</span>
              </span>
              <div className="flex items-center gap-2">
                {stdin && (
                  <button
                    type="button"
                    onClick={() => onStdinChange?.('')}
                    className="text-[10px] text-slate-400 hover:text-rose-400 flex items-center gap-0.5 transition"
                    title="Clear input"
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>Clear</span>
                  </button>
                )}
              </div>
            </div>
            <textarea
              value={stdin}
              onChange={(e) => onStdinChange?.(e.target.value)}
              placeholder={"Type input here (one per line)\nExample for int(input()):\n10\n20"}
              spellCheck={false}
              className="flex-1 w-full p-2.5 bg-[#0f1219] text-emerald-300 text-xs font-mono leading-5 focus:outline-none focus:ring-1 focus:ring-inset focus:ring-indigo-500/60 resize-none placeholder:text-slate-600"
            />
          </div>

          {/* OUTPUT BOX */}
          <div className="flex-1 flex flex-col min-h-0">
            <div className="flex items-center justify-between px-3 py-1.5 bg-slate-900/70 border-b border-slate-800/80 shrink-0">
              <span className="text-[10px] font-bold uppercase tracking-wider text-emerald-300">
                Output
              </span>
              <div className="flex items-center gap-2">
                {batchOutput?.time && (
                  <span className="text-[10px] text-slate-400">{batchOutput.time}s</span>
                )}
                {batchOutput?.status && <CompactStatusBadge status={batchOutput.status} />}
                {batchOutputText && (
                  <button
                    type="button"
                    onClick={() => handleCopy(batchOutputText)}
                    className="text-[10px] text-slate-400 hover:text-slate-200 flex items-center gap-0.5"
                    title="Copy output"
                  >
                    <Copy className="w-3 h-3" />
                    <span>{copyDone ? 'Copied' : ''}</span>
                  </button>
                )}
                {batchOutput && onClearBatchOutput && (
                  <button
                    type="button"
                    onClick={onClearBatchOutput}
                    className="text-[10px] text-slate-400 hover:text-rose-400"
                    title="Clear output"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                )}
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-2.5 bg-[#0b0d12] space-y-2">
              {isBatchRunning ? (
                <div className="flex items-center gap-2 text-indigo-300 text-xs py-2">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Executing program...</span>
                </div>
              ) : batchOutput ? (
                <>
                  {batchOutput.stdout ? (
                    <pre className="text-emerald-400 whitespace-pre-wrap break-words leading-5">
                      {batchOutput.stdout}
                    </pre>
                  ) : null}
                  {batchOutput.stderr ? (
                    <pre className="text-rose-300 whitespace-pre-wrap break-words leading-5 p-2 rounded-lg bg-rose-950/30 border border-rose-900/50">
                      {batchOutput.stderr}
                    </pre>
                  ) : null}
                  {!batchOutput.stdout && !batchOutput.stderr && (
                    <p className="text-slate-500 italic">(No output generated)</p>
                  )}

                  {/* Helpful EOF / Missing Input Card with 1-click Live Interactive button */}
                  {batchOutput.needsInput && (
                    <div className="p-2.5 rounded-xl bg-amber-950/40 border border-amber-700/50 text-amber-200 space-y-2 font-sans">
                      <p className="text-[11px] leading-relaxed">
                        {batchOutput.inputHint || 'This program waited for input. Enter values in the STDIN box above or run in Interactive Mode.'}
                      </p>
                      <button
                        type="button"
                        onClick={handleStartInteractive}
                        className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-bold inline-flex items-center gap-1 transition"
                      >
                        <Terminal className="w-3 h-3" />
                        <span>Switch to Interactive &amp; Run</span>
                      </button>
                    </div>
                  )}
                </>
              ) : (
                <div className="text-slate-500 text-[11px] font-sans leading-relaxed space-y-1.5">
                  <p>
                    Enter values in <strong className="text-indigo-300">STDIN</strong> above (works with <code className="text-emerald-300">input()</code>, <code className="text-emerald-300">cin</code>, <code className="text-emerald-300">scanf</code>, <code className="text-emerald-300">Scanner</code>) and click <strong className="text-emerald-400">Run</strong>.
                  </p>
                  <p className="text-slate-600">
                    Want to type inputs one-by-one as the program prompts? Switch to <button type="button" onClick={() => setMode('interactive')} className="text-emerald-400 underline font-semibold">Interactive</button> mode.
                  </p>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ── MODE 2: LIVE INTERACTIVE TERMINAL ──────────────────────────────── */}
      {mode === 'interactive' && (
        <div className="flex-1 flex flex-col min-h-0">
          <div className="flex items-center justify-between px-3 py-1.5 bg-slate-900/70 border-b border-slate-800/80 shrink-0">
            <span className="text-[10px] font-bold uppercase tracking-wider text-emerald-300 flex items-center gap-1.5">
              <span>Live Interactive Terminal</span>
            </span>
            <div className="flex items-center gap-2">
              {intTime && <span className="text-[10px] text-slate-400">{intTime}s</span>}
              {intStatus !== 'idle' && intStatus !== 'starting' && <CompactStatusBadge status={intStatus} />}
              {intChunks.length > 0 && (
                <button
                  type="button"
                  onClick={() => setIntChunks([])}
                  className="text-[10px] text-slate-400 hover:text-rose-400"
                  title="Clear terminal"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              )}
            </div>
          </div>

          {/* Terminal Transcript */}
          <div
            className="flex-1 overflow-y-auto p-3 bg-[#0b0d12] text-xs leading-5 cursor-text"
            onClick={() => { if (intStatus === 'running') inputBoxRef.current?.focus(); }}
          >
            {intStatus === 'idle' && intChunks.length === 0 ? (
              <div className="text-slate-500 text-[11px] font-sans space-y-2 leading-relaxed">
                <p>
                  Click <strong className="text-emerald-400">Run Live</strong> to execute your program interactively.
                </p>
                <p>
                  Whenever your program asks for input (like Python&apos;s <code className="text-emerald-300">int(input(&quot;Enter n: &quot;))</code>, C&apos;s <code className="text-emerald-300">scanf</code>, C++&apos;s <code className="text-emerald-300">cin</code>, or Java&apos;s <code className="text-emerald-300">Scanner</code>), type your value below and press <strong>Enter</strong>.
                </p>
              </div>
            ) : intStatus === 'starting' ? (
              <div className="flex items-center gap-2 text-indigo-300">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>Compiling &amp; starting interactive session...</span>
              </div>
            ) : (
              <div className="whitespace-pre-wrap break-words">
                {intChunks.map((chunk, i) => {
                  if (chunk.type === 'stdin') {
                    return <span key={i} className="text-sky-300 font-bold">{chunk.text}</span>;
                  }
                  if (chunk.type === 'stderr') {
                    return <span key={i} className="text-rose-400">{chunk.text}</span>;
                  }
                  return <span key={i} className="text-emerald-300">{chunk.text}</span>;
                })}
                {intStatus === 'running' && (
                  <span className="inline-block w-2 h-3.5 bg-emerald-400 align-middle ml-0.5 animate-pulse" />
                )}
                {intStatus !== 'running' && intStatus !== 'idle' && intStatus !== 'starting' && (
                  <div className="mt-2 pt-1.5 border-t border-slate-800/80 text-[10px] text-slate-500">
                    Program finished — status: <strong className="text-slate-300">{intStatus}</strong>{intTime ? ` (${intTime}s)` : ''}
                  </div>
                )}
                <div ref={termEndRef} />
              </div>
            )}
          </div>

          {/* Live Input Entry Bar */}
          <form
            onSubmit={handleSendInput}
            className="flex items-center gap-2 px-2.5 py-2 bg-[#141720] border-t border-slate-800 shrink-0"
          >
            <span className={`font-bold text-xs ${intStatus === 'running' ? 'text-emerald-400' : 'text-slate-600'}`}>
              &gt;
            </span>
            <input
              ref={inputBoxRef}
              type="text"
              value={intInput}
              onChange={(e) => setIntInput(e.target.value)}
              disabled={intStatus !== 'running'}
              placeholder={intStatus === 'running' ? 'Type input & press Enter...' : 'Click "Run Live" to start'}
              className="flex-1 bg-transparent text-sky-200 text-xs focus:outline-none placeholder:text-slate-600 disabled:opacity-50"
            />
            <button
              type="submit"
              disabled={intStatus !== 'running' || isSendingInput}
              className="px-2.5 py-1 rounded-lg bg-sky-600 hover:bg-sky-500 text-white font-bold text-[10px] flex items-center gap-1 transition disabled:opacity-40"
              title="Send line to program stdin"
            >
              <CornerDownLeft className="w-3 h-3" />
              <span>Enter</span>
            </button>
          </form>
        </div>
      )}
    </div>
  );
}
