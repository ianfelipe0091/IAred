"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const crypto = require("node:crypto");
const { isNewer, updateKind, download } = require("../updater.js");

test("compara versões", () => {
  assert.equal(isNewer("1.2.1", "1.2.0"), true);
  assert.equal(isNewer("1.10.0", "1.9.9"), true);
  assert.equal(isNewer("2.0", "1.99.99"), true);
  assert.equal(isNewer("1.2.0", "1.2.0"), false);
  assert.equal(isNewer("1.1.9", "1.2.0"), false);
});

test("escolhe o instalador deste computador", () => {
  const kind = updateKind();
  const expected = { win32: ["windows"], darwin: ["mac"], linux: ["linuxDebAmd64", "linuxDebArm64", "linuxAppImageAmd64", "linuxAppImageArm64"] }[process.platform];
  assert.ok(expected.includes(kind), kind);
});

function fakeFetch(bytes) {
  return async () =>
    new Response(
      new ReadableStream({
        start(c) {
          for (let i = 0; i < bytes.length; i += 1000) c.enqueue(bytes.subarray(i, i + 1000));
          c.close();
        },
      }),
      { headers: { "content-length": String(bytes.length) } },
    );
}

test("baixa com progresso e confere o SHA-256", async () => {
  const bytes = crypto.randomBytes(5000);
  const sha = crypto.createHash("sha256").update(bytes).digest("hex");
  const real = global.fetch;
  global.fetch = fakeFetch(bytes);
  try {
    const progress = [];
    const dest = await download({ name: "kira-teste.bin", size: 5000, digest: `sha256:${sha}` }, "windows", (p) => progress.push(p.pct));
    assert.deepEqual(fs.readFileSync(dest), bytes);
    assert.equal(progress[progress.length - 1], 100);
    await assert.rejects(download({ name: "x.bin", size: 5000, digest: `sha256:${"0".repeat(64)}` }, "windows", () => {}), /SHA-256/);
  } finally {
    global.fetch = real;
  }
});
