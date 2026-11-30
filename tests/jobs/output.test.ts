import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, rmSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {agentDir, manager, owner, testShell} from '../support/jobs.ts';
import {shellArgument} from '../../src/jobs/launch/presets.ts';
import {readJobLog} from '../../src/jobs/output.ts';
import {normalizeVisibleText} from '../../src/jobs/terminal/visible-text.ts';

test('real PTY reads mask password echoes across raw pages, preserve redraws and publish one bounded final preview', {timeout: 15000}, async () => {
  const root = agentDir(), jobs = manager(root), secret = 'PRIVATE_PASSWORD_中文';
  const script = String.raw`process.stdout.write('\x1b[32mabcdef\x1b[3DXYZ\x1b[K\x1b[0m\n');
process.stdout.write('tick\ntick\n');
process.stdout.write('\x1b[?1049hfull-screen\x1b[?1049l\nPassword: ');
process.stdin.once('data',()=>{process.stdout.write('accepted\n');process.exit(0);});`;
  try {
    assert.equal(normalizeVisibleText('中文\x1b[3GXY\x1b[K\n'), '中XY\n');
    assert.equal(normalizeVisibleText('abc\bX\n'), 'abX\n');
    const job = await jobs.start({...owner, cwd: root, mode: 'pty', command: [process.execPath, '-e', script].map(shellArgument).join(' ')}, testShell());
    const path = jobs.logPath(job, 'output');
    const deadline = Date.now() + 5000;
    while (!readFileSync(path, 'utf8').includes('Password:')) { assert.ok(Date.now() < deadline); await delay(10); }
    jobs.write(job.id, secret + '\r', {source: 'model', kind: 'text', text: secret, sensitive: true});
    const ended = await jobs.wait(job.id), raw = readFileSync(path);
    assert.ok(raw.includes(Buffer.from(secret)), 'original program output remains on disk');
    assert.ok(!readFileSync(jobs.logPath(job, 'input'), 'utf8').includes(secret));
    const page = await readJobLog(jobs, ended, undefined, {});
    assert.match(page.text, /abcXYZ/); assert.match(page.text, /tick  \[×2\]/);
    assert.match(page.text, /Full-screen terminal output/); assert.match(page.text, /Password:/);
    assert.match(page.text, /accepted/); assert.ok(!page.text.includes(secret));
    const at = raw.indexOf(Buffer.from(secret)), partial = await readJobLog(jobs, ended, 'output', {offset: at + 3, limitBytes: 8});
    assert.equal(partial.offset, at + 3); assert.equal(partial.nextOffset, at + 11);
    assert.ok(!partial.text.includes('VATE') && !partial.text.includes('PASSWORD'));
    const found = await readJobLog(jobs, ended, 'output', {offset: at, search: 'PRIVATE_PASSWORD', context: 1});
    assert.equal(found.matches, 0); assert.ok(!found.text.includes(secret));
    assert.ok(ended.fullScreen); assert.ok(Buffer.byteLength(ended.outputPreview!) <= 2048);
    assert.ok(!ended.outputPreview!.includes(secret)); assert.match(ended.outputPreview!, /accepted/);
    const stopping = await jobs.start({...owner, cwd: root, command: 'echo stop-output; read line'}, testShell());
    const stoppingLog = jobs.logPath(stopping, 'stdout');
    while (!readFileSync(stoppingLog, 'utf8').includes('stop-output')) await delay(10);
    const stopped = await jobs.stop(stopping.id);
    assert.equal(stopped.job.state, 'stopped'); assert.match(stopped.job.outputPreview!, /stop-output/);
  } finally { await jobs.shutdown(Date.now() + 5000); rmSync(root, {recursive: true, force: true}); }
});

test('a failed pipe job previews stderr first within the same 2048 bytes; a successful one previews stdout', {timeout: 20000}, async () => {
  const root = agentDir(), jobs = manager(root);
  try {
    const failing = await jobs.start({...owner, cwd: root, command: 'echo out-ok; for i in $(seq 1 120); do echo "err line $i padding padding padding" >&2; done; exit 1'}, testShell());
    const failed = await jobs.wait(failing.id), preview = failed.outputPreview!;
    assert.equal(failed.state, 'failed'); assert.ok(Buffer.byteLength(preview) <= 2048);
    const errBytes = Buffer.byteLength(preview.slice(preview.indexOf('stderr:')));
    assert.ok(errBytes > 1100, `stderr led with ${errBytes} bytes`); assert.match(preview, /out-ok/); assert.match(preview, /err line 120/);
    const passing = await jobs.start({...owner, cwd: root, command: 'echo err-note >&2; for i in $(seq 1 120); do echo "out line $i padding padding padding"; done'}, testShell());
    const done = await jobs.wait(passing.id), text = done.outputPreview!;
    assert.equal(done.state, 'completed'); assert.ok(Buffer.byteLength(text) <= 2048);
    const outBytes = Buffer.byteLength(text.slice(text.indexOf('stdout:'), text.indexOf('stderr:')));
    assert.ok(outBytes > 1100, `stdout led with ${outBytes} bytes`); assert.match(text, /err-note/); assert.match(text, /out line 120/);
    const quiet = await jobs.start({...owner, cwd: root, command: 'echo only-out'}, testShell());
    assert.equal((await jobs.wait(quiet.id)).outputPreview, 'stdout:\nonly-out\n');
  } finally { await jobs.shutdown(Date.now() + 5000); rmSync(root, {recursive: true, force: true}); }
});

test('a failed pipe preview keeps the complete last stderr line at the byte-budget boundary', {timeout: 20000}, async () => {
  const root = agentDir(), jobs = manager(root);
  const prefix = 'stdout:\nout-ok\n\nstderr:\n', limit = 2048 - Buffer.byteLength(prefix);
  const last = '最终诊断: failed\n', row = 'progress 中文\n';
  try {
    for (const size of [limit - 1, limit, limit + 1]) {
      const padding = size - Buffer.byteLength(last) - 1, rowBytes = Buffer.byteLength(row);
      const output = row.repeat(Math.floor(padding / rowBytes)) + '.'.repeat(padding % rowBytes) + '\n' + last;
      const script = `process.stdout.write('out-ok\\n'); process.stderr.write(${JSON.stringify(output)}); process.exitCode = 1;`;
      const job = await jobs.start({...owner, cwd: root, command: [process.execPath, '-e', script].map(shellArgument).join(' ')}, testShell());
      const failed = await jobs.wait(job.id), preview = failed.outputPreview!;
      assert.equal(readFileSync(jobs.logPath(failed, 'stderr')).length, size);
      assert.ok(Buffer.byteLength(preview) <= 2048 && preview.endsWith(last), `preview for ${size} stderr bytes`);
      if (size <= limit) assert.equal(preview, prefix + output);
    }
  } finally { await jobs.shutdown(Date.now() + 5000); rmSync(root, {recursive: true, force: true}); }
});
