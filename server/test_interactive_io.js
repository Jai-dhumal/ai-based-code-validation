import assert from 'assert';
import { app, executeCodeInternal, executeBatchTestcasesInternal } from './index.js';
import {
  startInteractiveSession,
  pollInteractiveSession,
  sendInteractiveInput,
  stopInteractiveSession
} from './services/interactiveRunner.js';
import os from 'os';
import fs from 'fs';
import path from 'path';

function getPythonCommand() {
  const customWin = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', 'Python312', 'python.exe');
  if (fs.existsSync(customWin)) return customWin;
  return os.platform() === 'win32' ? 'python' : 'python3';
}
function getCCompilerCommand() {
  if (os.platform() === 'win32' && fs.existsSync('C:\\MinGW\\bin\\gcc.exe')) return 'C:\\MinGW\\bin\\gcc.exe';
  return 'gcc';
}
function getCppCompilerCommand() {
  if (os.platform() === 'win32' && fs.existsSync('C:\\MinGW\\bin\\g++.exe')) return 'C:\\MinGW\\bin\\g++.exe';
  return 'g++';
}
function getJavaBin(name) {
  if (process.env.JAVA_HOME) {
    const p = path.join(process.env.JAVA_HOME, 'bin', os.platform() === 'win32' ? `${name}.exe` : name);
    if (fs.existsSync(p)) return p;
  }
  return name;
}

const deps = {
  getPythonCommand,
  getCCompilerCommand,
  getCppCompilerCommand,
  getJavaCommand: () => getJavaBin('java'),
  getJavacCommand: () => getJavaBin('javac'),
  ensureJdkProvisioned: async () => {}
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForOutput(sessionId, predicate, timeoutMs = 8000) {
  let cursor = 0;
  let allChunks = [];
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const data = pollInteractiveSession(sessionId, cursor);
    assert(data, 'Session should exist');
    if (data.chunks.length > 0) {
      allChunks = allChunks.concat(data.chunks);
      cursor = data.nextCursor;
    }
    const combined = allChunks.filter(c => c.type !== 'stdin').map(c => c.text).join('');
    if (predicate({ combined, chunks: allChunks, status: data.status })) {
      return { combined, chunks: allChunks, status: data.status, cursor };
    }
    if (data.status !== 'running') {
      return { combined, chunks: allChunks, status: data.status, cursor };
    }
    await sleep(80);
  }
  throw new Error(`Timed out waiting for interactive output (got: ${JSON.stringify(allChunks)})`);
}

async function runTests() {
  console.log('================================================================');
  console.log('🧪 TESTING ONECOMPILER-STYLE STDIN & LIVE INTERACTIVE TERMINAL');
  console.log('================================================================\n');

  let passed = 0;
  let total = 0;

  async function test(name, fn) {
    total++;
    try {
      await fn();
      passed++;
      console.log(`  ✅ [PASS] ${name}`);
    } catch (err) {
      console.error(`  ❌ [FAIL] ${name}: ${err.message}`);
    }
  }

  await test('Batch STDIN: Python int(input()) with multiline stdin', async () => {
    const res = await executeCodeInternal({
      language: 'python',
      code: 'a = int(input())\nb = int(input())\nprint(a + b)',
      stdin: '15\n27'
    });
    assert.strictEqual(res.status, 'Accepted', `Expected Accepted, got ${res.status} (${res.stderr})`);
    assert.strictEqual(res.stdout, '42', `Expected 42, got "${res.stdout}"`);
  });

  await test('Missing STDIN detection: Python int(input()) with empty stdin flags needsInput', async () => {
    const res = await executeCodeInternal({
      language: 'python',
      code: 'n = int(input("Enter n: "))\nprint(n * 2)',
      stdin: ''
    });
    assert.strictEqual(res.status, 'Runtime Error');
    assert.strictEqual(res.needsInput, true, 'Should set needsInput=true for EOFError');
    assert(res.inputHint && res.inputHint.length > 10, 'Should provide helpful inputHint');
  });

  await test('Interactive Python: Live prompts + step-by-step int(input())', async () => {
    const started = await startInteractiveSession({
      language: 'python',
      code: 'a = int(input("Enter first: "))\nb = int(input("Enter second: "))\nprint("Sum:", a + b)',
      ...deps
    });
    assert(started.ok, `Start failed: ${started.stderr}`);

    const r1 = await waitForOutput(started.sessionId, ({ combined }) => combined.includes('Enter first:'));
    assert(r1.combined.includes('Enter first:'), 'Should flush first prompt immediately');

    const inp1 = sendInteractiveInput(started.sessionId, '15');
    assert(inp1.ok, `Input 1 failed: ${inp1.error}`);

    const r2 = await waitForOutput(started.sessionId, ({ combined }) => combined.includes('Enter second:'));
    assert(r2.combined.includes('Enter second:'), 'Should flush second prompt immediately');

    const inp2 = sendInteractiveInput(started.sessionId, '27');
    assert(inp2.ok, `Input 2 failed: ${inp2.error}`);

    const r3 = await waitForOutput(started.sessionId, ({ status }) => status !== 'running');
    assert.strictEqual(r3.status, 'Accepted', `Expected Accepted, got ${r3.status}`);
    assert(r3.combined.includes('Sum: 42'), `Expected "Sum: 42", got "${r3.combined}"`);
  });

  await test('Interactive C: Live printf prompt + scanf input', async () => {
    const started = await startInteractiveSession({
      language: 'c',
      code: '#include <stdio.h>\nint main() {\n  int x, y;\n  printf("X: ");\n  scanf("%d", &x);\n  printf("Y: ");\n  scanf("%d", &y);\n  printf("Total=%d\\n", x + y);\n  return 0;\n}',
      ...deps
    });
    assert(started.ok, `Start failed: ${started.stderr}`);
    await waitForOutput(started.sessionId, ({ combined }) => combined.includes('X:'));
    assert(sendInteractiveInput(started.sessionId, '12').ok);
    await waitForOutput(started.sessionId, ({ combined }) => combined.includes('Y:'));
    assert(sendInteractiveInput(started.sessionId, '30').ok);
    const done = await waitForOutput(started.sessionId, ({ status }) => status !== 'running');
    assert.strictEqual(done.status, 'Accepted');
    assert(done.combined.includes('Total=42'), `Got: "${done.combined}"`);
  });

  await test('Interactive C++: Live cout prompt + cin input', async () => {
    const started = await startInteractiveSession({
      language: 'cpp',
      code: '#include <iostream>\nusing namespace std;\nint main() {\n  int a, b;\n  cout << "A: ";\n  cin >> a;\n  cout << "B: ";\n  cin >> b;\n  cout << "Ans=" << (a * b) << endl;\n  return 0;\n}',
      ...deps
    });
    assert(started.ok, `Start failed: ${started.stderr}`);
    await waitForOutput(started.sessionId, ({ combined }) => combined.includes('A:'));
    assert(sendInteractiveInput(started.sessionId, '6').ok);
    await waitForOutput(started.sessionId, ({ combined }) => combined.includes('B:'));
    assert(sendInteractiveInput(started.sessionId, '7').ok);
    const done = await waitForOutput(started.sessionId, ({ status }) => status !== 'running');
    assert.strictEqual(done.status, 'Accepted');
    assert(done.combined.includes('Ans=42'), `Got: "${done.combined}"`);
  });

  await test('Interactive Java: Live prompt + Scanner input', async () => {
    const started = await startInteractiveSession({
      language: 'java',
      code: 'import java.util.Scanner;\npublic class Main {\n  public static void main(String[] args) {\n    Scanner sc = new Scanner(System.in);\n    System.out.print("Num: ");\n    int n = sc.nextInt();\n    System.out.println("Double=" + (n * 2));\n  }\n}',
      ...deps
    });
    assert(started.ok, `Start failed: ${started.stderr}`);
    await waitForOutput(started.sessionId, ({ combined }) => combined.includes('Num:'));
    assert(sendInteractiveInput(started.sessionId, '21').ok);
    const done = await waitForOutput(started.sessionId, ({ status }) => status !== 'running');
    assert.strictEqual(done.status, 'Accepted');
    assert(done.combined.includes('Double=42'), `Got: "${done.combined}"`);
  });

  await test('Interactive JavaScript: Live readline input', async () => {
    const started = await startInteractiveSession({
      language: 'javascript',
      code: "const readline = require('readline');\nconst rl = readline.createInterface({ input: process.stdin, output: process.stdout });\nrl.question('Name: ', (name) => { console.log('Hi ' + name); rl.close(); process.exit(0); });",
      ...deps
    });
    assert(started.ok, `Start failed: ${started.stderr}`);
    await waitForOutput(started.sessionId, ({ combined }) => combined.includes('Name:'));
    assert(sendInteractiveInput(started.sessionId, 'Alice').ok);
    const done = await waitForOutput(started.sessionId, ({ status }) => status !== 'running');
    assert.strictEqual(done.status, 'Accepted');
    assert(done.combined.includes('Hi Alice'), `Got: "${done.combined}"`);
  });

  await test('Interactive Stop: Kills infinite loop cleanly', async () => {
    const started = await startInteractiveSession({
      language: 'python',
      code: 'import time\nprint("started")\nwhile True:\n    time.sleep(0.2)',
      ...deps
    });
    assert(started.ok, `Start failed: ${started.stderr}`);
    await waitForOutput(started.sessionId, ({ combined }) => combined.includes('started'));
    const stopped = stopInteractiveSession(started.sessionId);
    assert(stopped.ok);
    assert.strictEqual(stopped.status, 'stopped');
  });

  await test('Batch Java Scanner: empty stdin reports needsInput & primaryStatus=Runtime Error (not Wrong Answer)', async () => {
    const res = await executeBatchTestcasesInternal({
      language: 'java',
      code: 'import java.util.Scanner;\npublic class Solution {\n  public static void main(String[] args) {\n    Scanner sc = new Scanner(System.in);\n    int n = sc.nextInt();\n    System.out.println(n);\n  }\n}',
      testcases: [{ input: '', expectedOutput: '(Any)' }]
    });
    assert.strictEqual(res.allPassed, false);
    assert.strictEqual(res.primaryStatus, 'Runtime Error', `Expected Runtime Error, got ${res.primaryStatus}`);
    assert.strictEqual(res.needsInput, true, 'Expected batch needsInput=true');
    assert.strictEqual(res.results[0].needsInput, true, 'Expected case needsInput=true');
  });

  await test('Batch Java Scanner: with stdin passes Accepted', async () => {
    const res = await executeBatchTestcasesInternal({
      language: 'java',
      code: 'import java.util.Scanner;\npublic class Solution {\n  public static void main(String[] args) {\n    Scanner sc = new Scanner(System.in);\n    int a = sc.nextInt();\n    int b = sc.nextInt();\n    System.out.println(a + b);\n  }\n}',
      testcases: [{ input: '10 20', expectedOutput: '(Any)' }]
    });
    assert.strictEqual(res.allPassed, true, `Expected pass, got ${JSON.stringify(res.results)}`);
    assert.strictEqual(res.primaryStatus, 'Accepted');
    assert.strictEqual(res.results[0].actualOutput, '30');
  });

  await test('HTTP API: /api/compile (EOF detection) + /api/compile/interactive/* flow', async () => {
    const srv = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const eofRes = await fetch(`${base}/api/compile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          language: 'python',
          code: 'n = int(input("Enter n: "))\nprint(n * 3)',
          stdin: ''
        })
      }).then(r => r.json());
      assert.strictEqual(eofRes.status, 'Runtime Error');
      assert.strictEqual(eofRes.needsInput, true);

      const started = await fetch(`${base}/api/compile/interactive/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          language: 'python',
          code: 'x = int(input("Num: "))\nprint("Out=" + str(x + 10))'
        })
      }).then(r => r.json());
      assert.strictEqual(started.ok, true);
      assert(started.sessionId);

      await sleep(300);
      const p1 = await fetch(`${base}/api/compile/interactive/${started.sessionId}?cursor=0`).then(r => r.json());
      const out1 = (p1.chunks || []).map(c => c.text).join('');
      assert(out1.includes('Num:'), `Expected prompt in HTTP poll, got: "${out1}"`);

      const sent = await fetch(`${base}/api/compile/interactive/${started.sessionId}/input`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: '32' })
      }).then(r => r.json());
      assert.strictEqual(sent.ok, true);

      await sleep(300);
      const p2 = await fetch(`${base}/api/compile/interactive/${started.sessionId}?cursor=${p1.nextCursor}`).then(r => r.json());
      const out2 = (p2.chunks || []).filter(c => c.type !== 'stdin').map(c => c.text).join('');
      assert(out2.includes('Out=42'), `Expected Out=42 in HTTP poll, got: "${out2}"`);
      assert.strictEqual(p2.status, 'Accepted');
    } finally {
      srv.close();
    }
  });

  console.log('\n================================================================');
  console.log(`📊 INTERACTIVE I/O TEST RESULTS: ${passed}/${total} PASSED`);
  console.log('================================================================\n');

  if (passed !== total) process.exit(1);
  process.exit(0);
}

runTests().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
