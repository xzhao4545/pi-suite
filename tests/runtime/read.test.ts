import { test } from "node:test";
import assert from "node:assert/strict";
import { closeSync, createWriteStream, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { fileSource, pageNote, readBounded, textSource } from "../../src/runtime/read.ts";
import { normalizeVisibleText } from "../../src/jobs/terminal/visible-text.ts";
import { sanitizeText } from "../../src/runtime/text.ts";

const plain = (text: string) => text;

test("a log within limitBytes is returned whole", async () => {
  const text = "line 1\nline 2\n".repeat(30);
  const page = await readBounded(textSource(text), {}, plain);
  assert.equal(page.text, text); assert.equal(page.endOfStream, true); assert.equal(page.truncated, undefined);
});

for (const [label, bytes] of [["1 MiB", 1 << 20], ["100 MiB", 100 << 20]] as const) {
  test(`${label} log: head, middle error lines and tail fit the budget with exact resume ranges`, { timeout: 120000 }, async () => {
    const path = join(mkdtempSync(join(tmpdir(), "pi-suite-read-")), "out.log");
    const out = createWriteStream(path);
    const row = "progress ".padEnd(99, ".") + "\n";
    const rows = Math.floor(bytes / row.length);
    let chunk = "";
    for (let i = 0; i < rows; i++) {
      chunk += i === Math.floor(rows / 3) ? "ERROR: first failure here\n".padEnd(100, " ") : i === Math.floor(rows * 2 / 3) ? "Traceback (most recent call last)\n".padEnd(100, " ") : row;
      if (chunk.length > 1 << 20) { if (!out.write(chunk)) await once(out, "drain"); chunk = ""; }
    }
    out.end(chunk + "final result: 3 failed\n");
    await once(out, "finish");
    const source = await fileSource(path);
    try {
      const started = Date.now();
      const page = await readBounded(source, { limitBytes: 16384 }, plain);
      assert.ok(Buffer.byteLength(page.text) <= 16384 + 512, `budget kept: ${Buffer.byteLength(page.text)}`);
      assert.match(page.text, /^progress/); assert.match(page.text, /final result: 3 failed\n?$/);
      assert.match(page.text, /> ERROR: first failure here/); assert.match(page.text, /> Traceback/);
      assert.match(page.text, /omitted \(bytes \d+–\d+\), 2 matching lines/);
      const { head, keys, tail, omittedBytes } = page.truncated!;
      assert.equal(head[0], 0); assert.equal(tail[1], source.size); assert.equal(omittedBytes, tail[0] - head[1]);
      assert.equal(keys.length, 2);
      for (const [start, end] of keys) {
        assert.ok(start >= head[1] && end <= tail[0]);
        const context = (await source.read(start, end - start)).toString('utf8').trimEnd().split('\n');
        assert.equal(context.length, 3, 'each matching raw range contains one preceding and following line');
        assert.match(context[1], /ERROR|Traceback/); assert.ok(page.text.includes(context[0].trim()) && page.text.includes(context[2].trim()));
      }
      const resumed = await readBounded(source, { offset: head[1], limitBytes: 200 }, plain);
      assert.equal(resumed.offset, head[1]); assert.match(resumed.text, /^progress/);
      if (bytes > 1 << 20) assert.ok(Date.now() - started < 60000, "100 MiB default read finishes within a minute");
    } finally { await source.close(); }
  });
}

test("100 MiB logical line keeps complete regex semantics, bounded context and raw resume offsets", { timeout: 20000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-suite-long-line-")), path = join(root, "out.log");
  const file = openSync(path, "w"), chunk = Buffer.alloc(65536, 120), size = 100 << 20;
  try {
    // Markers live well beyond a returned page, and a Chinese code point crosses
    // the read-chunk boundary. Matching a cropped line would miss the final anchor.
    writeSync(file, "START");
    for (let written = 5; written < size - 3;) {
      const length = Math.min(chunk.length, size - 3 - written);
      writeSync(file, chunk, 0, length); written += length;
    }
    writeSync(file, "END\n\nNEXT\n");
    writeSync(file, "字 ERROR ", 65535, "utf8");
  } finally { closeSync(file); }
  const source = await fileSource(path);
  try {
    const first = await readBounded(source, { search: "/^START.*END$|^NEXT$/", context: 0, limitBytes: 1024 }, plain);
    assert.equal(first.matches, 1); assert.equal(first.nextOffset, size + 1); assert.equal(first.endOfStream, false);
    assert.match(first.text, /^1@0> START/); assert.match(first.text, /truncated/); assert.ok(Buffer.byteLength(first.text) <= 1024);
    const next = await readBounded(source, { search: "/^START.*END$|^NEXT$/", offset: first.nextOffset, context: 1 }, plain);
    assert.equal(next.matches, 1); assert.equal(next.endOfStream, true); assert.match(next.text, new RegExp(`2@${size + 2}> NEXT`));
    const noMatch = await readBounded(source, { search: "^START.*MISSING$", context: 1 }, plain);
    assert.equal(noMatch.matches, 0);
    const smart = await readBounded(source, { limitBytes: 1024 }, plain);
    assert.equal(smart.truncated!.keyLines, 1); assert.equal(smart.truncated!.keys.length, 1);
    assert.ok(Buffer.byteLength(smart.text) <= 1024 + 512); assert.ok(!smart.text.includes("\uFFFD"));
  } finally { await source.close(); rmSync(root, {recursive: true}); }
});

test("offset pages never split Chinese or emoji characters and rejoin to the original text", async () => {
  const text = "构建步骤：编译完成 ✅ 测试通过 🎉 日志 ".repeat(200);
  const source = textSource(text);
  let offset = 0, joined = "";
  for (let limit = 7; offset < source.size; limit = limit % 13 + 7) {
    const page = await readBounded(source, { offset, limitBytes: limit }, plain);
    assert.ok(!page.text.includes("\uFFFD"), `no replacement character at offset ${offset}`);
    assert.equal(page.offset, offset); assert.ok(page.nextOffset > offset);
    joined += page.text; offset = page.nextOffset;
  }
  assert.equal(joined, text);
  const late = await readBounded(source, { offset: 1, limitBytes: 64 }, plain);
  assert.ok(late.offset > 1, "a start inside a character moves to the next boundary");
});

test("search returns line numbers, byte offsets and context, and resumes after the match limit", async () => {
  const lines = Array.from({ length: 200 }, (_, i) => i % 3 === 0 ? `warn ${i}` : `ok ${i}`);
  const source = textSource(lines.join("\n") + "\n");
  const first = await readBounded(source, { search: "/^warn/", context: 1 }, plain);
  assert.equal(first.matches, 50); assert.equal(first.endOfStream, false);
  assert.match(first.text, /^1@0> warn 0\n2  ok 1/);
  const second = await readBounded(source, { search: "/^warn/", offset: first.nextOffset }, plain);
  assert.equal(second.offset, first.nextOffset);
  assert.equal(first.matches! + second.matches!, 67); assert.equal(second.endOfStream, true);
  const insensitive = await readBounded(textSource("A\nERROR x\n"), { search: "error" }, plain);
  assert.equal(insensitive.matches, 1);
  for (const request of [{ limitBytes: 1024 }, { search: 'ERROR', limitBytes: 1024 }]) {
    const page = await readBounded(textSource('head\nERROR ' + '字'.repeat(6000) + '\ntail\n'), request, plain);
    assert.ok(Buffer.byteLength(page.text) <= 1024 + (request.search ? 0 : 512));
    assert.match(page.text, /ERROR/); assert.match(page.text, /truncated/); assert.ok(!page.text.includes('\uFFFD'));
  }
  const contexts = await readBounded(textSource('x'.repeat(2048) + '\nERROR\n' + 'y'.repeat(2048) + '\nNEXT ERROR\n'),
    { search: 'ERROR', context: 1, limitBytes: 1024 }, plain);
  assert.ok(Buffer.byteLength(contexts.text) <= 1024); assert.match(contexts.text, /ERROR/);
  assert.equal(contexts.endOfStream, false);
  const continued = await readBounded(textSource('x'.repeat(2048) + '\nERROR\n' + 'y'.repeat(2048) + '\nNEXT ERROR\n'),
    { search: 'ERROR', offset: contexts.nextOffset }, plain);
  assert.match(continued.text, /NEXT ERROR/); assert.equal(contexts.matches! + continued.matches!, 2);
  assert.equal((await readBounded(textSource('warn one\nwarn two\nwarn three\n'), { search: '/warn/y' }, plain)).matches, 3);
  await assert.rejects(readBounded(source, { search: "(" }, plain), (error: { code?: string }) => error.code === "INVALID_ARGS");
});

test("PTY output reads as final visible text; pipe output drops control sequences", () => {
  assert.equal(normalizeVisibleText("\x1b[32m10%\r50%\r100%\x1b[0m done\n"), "100% done\n");
  assert.equal(normalizeVisibleText("tick\ntick\ntick\nend"), "tick  [×3]\nend");
  assert.equal(sanitizeText("\x1b[1mbold\x1b[0m\tcol\x07\n"), "bold\tcol\n");
});

test("line reads by 1-based or negative line, with lines and offset relative to the line start", async () => {
  const text = Array.from({ length: 300 }, (_, i) => `row ${i + 1}`).join("\n") + "\n";
  const source = textSource(text);
  const middle = await readBounded(source, { line: 200, lines: 3 }, plain);
  assert.equal(middle.text, "row 200\nrow 201\nrow 202\n");
  assert.deepEqual([middle.firstLine, middle.lastLine, middle.totalLines], [200, 202, 300]);
  assert.equal(middle.endOfStream, true); assert.match(pageNote(middle), /^ · lines 200-202 of 300$/);
  const last = await readBounded(source, { line: -2 }, plain);
  assert.equal(last.text, "row 299\nrow 300\n"); assert.equal(last.firstLine, 299); assert.equal(last.lastLine, 300); assert.equal(last.endOfStream, true);
  const whole = await readBounded(source, { line: -300 }, plain);
  assert.equal(whole.text.startsWith("row 1\n"), true);
  const shifted = await readBounded(source, { line: 200, offset: 4, lines: 1 }, plain);
  assert.equal(shifted.text, "200\n"); assert.equal(shifted.firstLine, 200);
  // A negative line that does not fit limitBytes keeps the newest lines, cut on a line boundary.
  for (const line of [-300, -250]) {
    const newest = await readBounded(source, { line, limitBytes: 64 }, plain);
    assert.ok(Buffer.byteLength(newest.text) <= 64); assert.equal(newest.endOfStream, true);
    assert.ok(newest.text.endsWith("row 300\n")); assert.equal(newest.lastLine, 300); assert.ok(newest.firstLine! > 250);
    assert.ok(newest.text.startsWith(`row ${newest.firstLine}\n`), "the first line is whole and numbered correctly");
  }
  const past = await readBounded(source, { line: 301 }, plain);
  assert.match(past.text, /has 300 lines/); assert.equal(past.endOfStream, true);
  await assert.rejects(readBounded(source, { line: 0 }, plain), (error: { code?: string }) => error.code === "INVALID_ARGS");
  const bare = await readBounded(textSource("a\nb"), { line: -1 }, plain);
  assert.equal(bare.text, "b"); assert.equal(bare.firstLine, 2); assert.equal(bare.totalLines, 2);
  const empty = await readBounded(textSource(""), { line: -5 }, plain);
  assert.equal(empty.text, ""); assert.equal(empty.totalLines, 0);
  const wide = await readBounded(textSource("字\n你好\n"), { line: 2, offset: 1 }, plain);
  assert.ok(!wide.text.includes("\uFFFD")); assert.equal(wide.text, "好\n");
});

test("search reports absolute line numbers that can be passed back as line", async () => {
  const text = Array.from({ length: 120 }, (_, i) => i === 99 ? "ERROR here" : `ok ${i + 1}`).join("\n") + "\n";
  const source = textSource(text);
  const found = await readBounded(source, { search: "ERROR", context: 0 }, plain);
  assert.match(found.text, /^100@\d+> ERROR here$/); assert.equal(found.endOfStream, true);
  const again = await readBounded(source, { line: 100, lines: 1 }, plain);
  assert.equal(again.text, "ERROR here\n");
  const fromLine = await readBounded(source, { line: 90, search: "ERROR", context: 1 }, plain);
  assert.match(fromLine.text, /^99  ok 99\n100@\d+> ERROR here\n101  ok 101$/);
  const paged = await readBounded(source, { search: "ok", limitBytes: 64 }, plain);
  assert.equal(paged.endOfStream, false); assert.match(pageNote(paged), /\+ matches/);
  const resumed = await readBounded(source, { search: "ERROR", context: 0, offset: 10 }, plain);
  assert.match(resumed.text, /^100@/);
});

test("without key lines the unused key share goes to the tail", async () => {
  const text = Array.from({ length: 200 }, (_, i) => `err line ${i + 1} padding padding padding\n`).join("");
  const page = await readBounded(textSource(text), { limitBytes: 1000 }, plain);
  assert.equal(page.truncated!.keyLines, 0);
  const [tailStart, end] = page.truncated!.tail;
  assert.ok(end - tailStart > 700, `tail keeps the unused share: ${end - tailStart}`);
  assert.ok(page.truncated!.head[1] <= tailStart && Buffer.byteLength(page.text) <= 1000 + 512);
  assert.equal(page.truncated!.omittedBytes, tailStart - page.truncated!.head[1]);
  assert.match(page.text, /err line 200 padding/);
});
