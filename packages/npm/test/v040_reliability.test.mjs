import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { redactText } from "../src/diagnostics.mjs";
import { createTask, createWorkspaceConfig } from "../src/models.mjs";
import { psToolhelpKillTree, terminateManagedProcess } from "../src/proc_tree.mjs";
import { validateReadyUrl } from "../src/readiness.mjs";
import { runTasks } from "../src/runner.mjs";
import { TomlParseError, parseToml } from "../src/toml.mjs";

function makeStream() {
  const chunks = [];
  return {
    stream: {
      isTTY: false,
      write(chunk) {
        chunks.push(String(chunk));
        return true;
      },
    },
    text: () => chunks.join(""),
  };
}

test("B1: watch restart before readiness does not release downstream", async () => {
  const dir = mkdtempSync(join(tmpdir(), "devup-b1-"));
  try {
    const triggerPath = join(dir, "trigger.txt");
    const markerPath = join(dir, "downstream.txt");
    writeFileSync(triggerPath, "v1\n", "utf8");

    const upCmd = `"${process.execPath}" -e "const fs=require('fs'); const t=fs.readFileSync('trigger.txt','utf8').trim(); console.log('UP:'+t); if(t==='v2') console.log('SERVICE_READY'); setTimeout(()=>{},10000);"`;
    const downCmd = `"${process.execPath}" -e "require('fs').writeFileSync('downstream.txt','ran'); console.log('DOWN_DONE');"`;

    const cfg = createWorkspaceConfig(dir);
    cfg.tasks = {
      up: createTask({
        name: "up",
        command: upCmd,
        source: "test",
        cwd: dir,
        readyPattern: "SERVICE_READY",
        readyTimeout: 8.0,
        watch: ["trigger.txt"],
        watchEnabled: true,
      }),
      down: createTask({
        name: "down",
        command: downCmd,
        source: "test",
        cwd: dir,
        dependsOn: ["up"],
      }),
    };

    const ac = new AbortController();
    const out = makeStream();

    const driver = (async () => {
      await new Promise((r) => setTimeout(r, 450));
      assert.equal(existsSync(markerPath), false, "downstream ran before upstream became ready");
      writeFileSync(triggerPath, "v2\n", "utf8");
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline && !existsSync(markerPath)) {
        await new Promise((r) => setTimeout(r, 100));
      }
      await new Promise((r) => setTimeout(r, 150));
      ac.abort();
    })();

    const results = await runTasks(
      cfg,
      ["down"],
      { color: false, portCheck: false, watchInterval: 0.15 },
      out.stream,
      ac.signal
    );
    await driver;

    assert.equal(existsSync(markerPath), true, `downstream should run after v2 ready:\n${out.text()}`);
    const byName = Object.fromEntries(results.map((r) => [r.name, r]));
    assert.equal(byName.down.status, "ok");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B2: universal ready_timeout applies to ready_pattern and AbortController cancellation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "devup-b2-"));
  try {
    const marker = join(dir, "down.txt");
    const cfg = createWorkspaceConfig(dir);
    cfg.tasks = {
      svc: createTask({
        name: "svc",
        command: `"${process.execPath}" -e "console.log('booting'); setTimeout(()=>{},10000);"`,
        source: "test",
        cwd: dir,
        readyPattern: "NEVER_ARRIVES",
        readyTimeout: 0.5,
      }),
      down: createTask({
        name: "down",
        command: `"${process.execPath}" -e "require('fs').writeFileSync('down.txt','x')"`,
        source: "test",
        cwd: dir,
        dependsOn: ["svc"],
      }),
    };
    const out = makeStream();
    const results = await runTasks(cfg, ["down"], { color: false, portCheck: false }, out.stream);
    const byName = Object.fromEntries(results.map((r) => [r.name, r]));
    assert.equal(byName.svc.status, "failed");
    assert.equal(byName.down.status, "skipped");
    assert.equal(existsSync(marker), false);
    assert.match(out.text(), /readiness check timed out/);

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 250);
    const out2 = makeStream();
    const cfg2 = createWorkspaceConfig(dir);
    cfg2.tasks = {
      svc: createTask({
        name: "svc",
        command: `"${process.execPath}" -e "setTimeout(()=>{},10000);"`,
        source: "test",
        cwd: dir,
        readyPattern: "NEVER_ARRIVES",
        readyTimeout: 10.0,
      }),
      down: createTask({
        name: "down",
        command: `"${process.execPath}" -e "require('fs').writeFileSync('down.txt','x')"`,
        source: "test",
        cwd: dir,
        dependsOn: ["svc"],
      }),
    };
    const results2 = await runTasks(cfg2, ["down"], { color: false, portCheck: false }, out2.stream, ac.signal);
    const byName2 = Object.fromEntries(results2.map((r) => [r.name, r]));
    assert.equal(byName2.svc.status, "stopped");
    assert.equal(byName2.down.status, "skipped");
    assert.equal(existsSync(marker), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B3: early exit with code 0 before readiness fails and skips downstream", async () => {
  const dir = mkdtempSync(join(tmpdir(), "devup-b3-"));
  try {
    const marker = join(dir, "down.txt");
    const cfg = createWorkspaceConfig(dir);
    cfg.tasks = {
      svc: createTask({
        name: "svc",
        command: `"${process.execPath}" -e "console.log('exiting early')"`,
        source: "test",
        cwd: dir,
        readyPattern: "READY",
        readyTimeout: 5.0,
      }),
      down: createTask({
        name: "down",
        command: `"${process.execPath}" -e "require('fs').writeFileSync('down.txt','x')"`,
        source: "test",
        cwd: dir,
        dependsOn: ["svc"],
      }),
    };
    const out = makeStream();
    const results = await runTasks(cfg, ["down"], { color: false, portCheck: false }, out.stream);
    const byName = Object.fromEntries(results.map((r) => [r.name, r]));
    assert.equal(byName.svc.status, "failed");
    assert.notEqual(byName.svc.exitCode, 0);
    assert.equal(byName.down.status, "skipped");
    assert.equal(existsSync(marker), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B4: Windows Toolhelp32 fallback is invoked when taskkill and CIM fail", async () => {
  if (process.platform !== "win32") return;

  let toolhelpCalledWith = null;
  const fakeManaged = {
    pid: 999999,
    pgid: 999999,
    exited: true,
    exitCode: 0,
    knownDescendants: new Set(),
    exitPromise: Promise.resolve(0),
    proc: { stdout: null, stderr: null, kill() {} },
  };
  await terminateManagedProcess(fakeManaged, 0.1, true, {
    runQuick: async () => ({ ok: false, code: 1, stdout: "", stderr: "denied" }),
    snapshotWindowsDescendants: async () => [],
    psToolhelpKillTree: async (pid) => {
      toolhelpCalledWith = pid;
      return true;
    },
  });
  assert.equal(toolhelpCalledWith, 999999);

  // Real Windows process tree kill via psToolhelpKillTree
  const dir = mkdtempSync(join(tmpdir(), "devup-toolhelp-"));
  try {
    const childPidFile = join(dir, "child.pid");
    const parentScript = `
      const { spawn } = require("child_process");
      const fs = require("fs");
      const child = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 30000)"], { stdio: "ignore" });
      fs.writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));
      setTimeout(() => {}, 30000);
    `;
    const parent = spawn(process.execPath, ["-e", parentScript], { stdio: "ignore", windowsHide: true });
    const deadline = Date.now() + 5000;
    while (!existsSync(childPidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const childPid = Number(readFileSync(childPidFile, "utf8").trim());
    assert.ok(Number.isInteger(childPid) && childPid > 0);

    const ok = await psToolhelpKillTree(parent.pid);
    assert.equal(ok, true);
    await new Promise((r) => setTimeout(r, 200));

    let childAlive = true;
    try {
      process.kill(childPid, 0);
    } catch {
      childAlive = false;
    }
    assert.equal(childAlive, false, "grandchild process should be terminated by psToolhelpKillTree");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("C1/C2/C3: bounded group buffer, invalid save-logs error handling, and redaction", async () => {
  const dir = mkdtempSync(join(tmpdir(), "devup-c-"));
  try {
    const logPath = join(dir, "logs", "out.log");
    const cfg = createWorkspaceConfig(dir);
    cfg.tasks = {
      chatty: createTask({
        name: "chatty",
        command: `"${process.execPath}" -e "for(let i=0;i<25;i++) console.log('line-'+i);"`,
        source: "test",
        cwd: dir,
      }),
    };
    const out = makeStream();
    const results = await runTasks(
      cfg,
      ["chatty"],
      { color: false, portCheck: false, bufferMode: "group", groupBufferLimit: 5, saveLogs: logPath },
      out.stream
    );
    assert.equal(results[0].status, "ok");
    const logText = readFileSync(logPath, "utf8");
    for (let i = 0; i < 25; i += 1) {
      assert.ok(out.text().includes(`line-${i}`));
      assert.ok(logText.includes(`line-${i}`));
    }

    // Byte-bounded group buffer, oversized individual line, and writable-stream backpressure
    const bigLine = "X".repeat(300);
    const bpChunks = [];
    const drainListeners = [];
    let writeCount = 0;
    const backpressureStream = {
      isTTY: false,
      once(ev, cb) {
        if (ev === "drain") drainListeners.push(cb);
      },
      write(chunk) {
        bpChunks.push(String(chunk));
        writeCount += 1;
        if (writeCount === 1) {
          setTimeout(() => {
            while (drainListeners.length > 0) drainListeners.shift()();
          }, 20);
          return false;
        }
        return true;
      },
    };
    const cfgBytes = createWorkspaceConfig(dir);
    cfgBytes.tasks = {
      big: createTask({
        name: "big",
        command: `"${process.execPath}" -e "console.log('a'.repeat(40)); console.log('b'.repeat(40)); console.log('${bigLine}');"`,
        source: "test",
        cwd: dir,
      }),
    };
    const resBytes = await runTasks(
      cfgBytes,
      ["big"],
      {
        color: false,
        portCheck: false,
        bufferMode: "group",
        groupBufferLimit: 100,
        groupBufferMaxBytes: 120,
      },
      backpressureStream
    );
    assert.equal(resBytes[0].status, "ok");
    assert.ok(bpChunks.join("").includes(bigLine));

    // Newline-free 150 KiB output & backpressure recovery when stream never emits drain
    const neverDrainChunks = [];
    const neverDrainStream = {
      isTTY: false,
      once() {
        // Intentionally never emits drain/error/close to verify bounded recovery
      },
      write(chunk) {
        neverDrainChunks.push(String(chunk));
        return false;
      },
    };
    const cfgNoNl = createWorkspaceConfig(dir);
    cfgNoNl.tasks = {
      nonl: createTask({
        name: "nonl",
        command: `"${process.execPath}" -e "process.stdout.write('Z'.repeat(150000))"`,
        source: "test",
        cwd: dir,
      }),
    };
    const resNoNl = await runTasks(
      cfgNoNl,
      ["nonl"],
      { color: false, portCheck: false, bufferMode: "group", groupBufferMaxBytes: 4096 },
      neverDrainStream
    );
    assert.equal(resNoNl[0].status, "ok");
    const zCount = (neverDrainChunks.join("").match(/Z/g) || []).length;
    assert.ok(zCount >= 150000, `expected >= 150000 Zs, got ${zCount}`);

    // C2: invalid save-logs path (parent is a regular file)
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "x", "utf8");
    const outBad = makeStream();
    const badResults = await runTasks(
      cfg,
      ["chatty"],
      { color: false, portCheck: false, saveLogs: join(blocker, "bad.log") },
      outBad.stream
    );
    assert.equal(badResults[0].status, "error");
    assert.notEqual(badResults[0].exitCode, 0);
    assert.match(outBad.text(), /Failed to open log file/);

    // C3: redaction of JSON secrets, Bearer tokens, URL creds
    const redacted = redactText(
      '{"api_key": "sk-secret-123456"} Authorization: Bearer tok_abc123 https://admin:pw123@example.com/api'
    );
    assert.equal(redacted.includes("sk-secret-123456"), false);
    assert.equal(redacted.includes("tok_abc123"), false);
    assert.equal(redacted.includes("pw123"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("D1/D3: validateReadyUrl parity and parseToml conformance", () => {
  for (const okUrl of [
    "http://127.0.0.1:8000/health",
    "https://localhost:8443/api?ready=1",
    "http://[::1]:8080/status",
    "http://example.com",
  ]) {
    assert.equal(validateReadyUrl(okUrl), okUrl);
  }
  for (const badUrl of [
    "",
    "ftp://localhost:21/file",
    "http://localhost:99999/health",
    "http://localhost:0/health",
    "http://localhost:abc/health",
    "http://:8000/health",
    "http://[::1/health",
    "http://user:pass@localhost:8000/health",
    "not a url",
  ]) {
    assert.throws(() => validateReadyUrl(badUrl), /Invalid ready_url/);
  }

  // Prototype keys and __proto__ pollution protection
  const protoDoc = parseToml(
    'toString = "ok"\nconstructor = "safe"\nprototype = "safe2"\n__proto__.polluted = true\n[__proto__.nested]\nx = 1\n'
  );
  assert.equal(protoDoc.toString, "ok");
  assert.equal(protoDoc.constructor, "safe");
  assert.equal(protoDoc.prototype, "safe2");
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal(Object.hasOwn(protoDoc, "__proto__"), true);
  assert.equal(protoDoc["__proto__"].polluted, true);
  assert.equal(protoDoc["__proto__"].nested.x, 1);

  // Conformance rejections
  for (const invalid of [
    "a.b = 1\n[a]\nc = 2\n",
    "a = { b = 1 }\na.c = 2\n",
    "x = 01\n",
    "x = 1__000\n",
    's = "\\uD800"\n',
  ]) {
    assert.throws(() => parseToml(invalid), TomlParseError);
  }
});
