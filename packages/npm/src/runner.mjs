import { createWriteStream, mkdirSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { StringDecoder } from "node:string_decoder";

import { BOLD, CYAN, DIM, GREEN, RED, YELLOW, assignServiceColors, style, supportsColor } from "./colors.mjs";
import { redactText } from "./diagnostics.mjs";
import { loadEnvFiles } from "./dotenv.mjs";
import { isFile, pathExists, which } from "./fs_utils.mjs";
import { createTaskResult } from "./models.mjs";
import { checkTaskPorts } from "./ports.mjs";
import {
  scheduleDescendantSnapshot,
  spawnManagedProcess,
  terminateManagedProcess,
} from "./proc_tree.mjs";
import { probeHttp, probeTcp } from "./readiness.mjs";
import { diffSnapshots, snapshotTree } from "./watcher.mjs";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatTimestamp() {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  const ms = String(now.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
}

const SHELL_BUILTINS = new Set(["echo", "cd", "set", "export", "exit", "true", "false", ":"]);
export const DEFAULT_GROUP_BUFFER_LIMIT = 2000;
export const DEFAULT_GROUP_BUFFER_MAX_BYTES = 1024 * 1024;
export const MAX_LINE_CHARS = 65536;

class OutputWriter {
  constructor(
    stream,
    serviceColors,
    padWidth,
    useColor,
    timestamps,
    showPrefix,
    {
      onlyServices = null,
      excludeServices = null,
      bufferMode = "line",
      groupBufferLimit = DEFAULT_GROUP_BUFFER_LIMIT,
      groupBufferMaxBytes = DEFAULT_GROUP_BUFFER_MAX_BYTES,
      logStream = null,
      verbose = false,
    } = {}
  ) {
    this._stream = stream;
    this._colors = serviceColors;
    this._padWidth = padWidth;
    this._useColor = useColor;
    this._timestamps = timestamps;
    this._showPrefix = showPrefix;
    this._only = onlyServices;
    this._exclude = excludeServices || new Set();
    this._bufferMode = bufferMode;
    this._bufferLimit = Math.max(1, Number(groupBufferLimit) || DEFAULT_GROUP_BUFFER_LIMIT);
    this._bufferMaxBytes = Math.max(1, Number(groupBufferMaxBytes) || DEFAULT_GROUP_BUFFER_MAX_BYTES);
    this._buffered = new Map();
    this._bufferedBytes = new Map();
    this._logStream = logStream;
    this.logWriteError = null;
    this._streamBackpressured = false;
    this._logBackpressured = false;
    this._drainWaiters = [];
    this._verbose = verbose;
  }

  _serviceVisible(service) {
    if (this._only !== null && !this._only.has(service)) return false;
    if (this._exclude.has(service)) return false;
    return true;
  }

  _formatServiceLine(service, line, ts = null) {
    const parts = [];
    if (this._timestamps) {
      parts.push(style(ts || formatTimestamp(), DIM, { enabled: this._useColor }));
    }
    if (this._showPrefix) {
      const tag = `[${service.padEnd(this._padWidth, " ")}]`;
      const color = this._colors[service] || "";
      parts.push(style(tag, BOLD, color, { enabled: this._useColor && Boolean(color) }));
    }
    const prefix = parts.join(" ");
    return prefix ? `${prefix} ${line}` : line;
  }

  disableLogStream(reason) {
    this._logBackpressured = false;
    if (this._logStream) {
      try {
        this._logStream.destroy();
      } catch {
        // Ignore
      }
      this._logStream = null;
    }
    this._notifyDrainWaiters();
    if (reason && !this.logWriteError) {
      this.logWriteError = reason;
      this._writeToStream(
        `${style(`[devup] Log file write error (disabling --save-logs): ${reason}`, RED, { enabled: this._useColor })}\n`
      );
    }
  }

  _writeToStream(text) {
    let ok = true;
    try {
      ok = this._stream.write(text);
    } catch {
      this._streamBackpressured = false;
      this._notifyDrainWaiters();
      return true;
    }
    if (ok === false && !this._streamBackpressured && typeof this._stream.once === "function") {
      this._streamBackpressured = true;
      const clearStream = () => {
        this._streamBackpressured = false;
        this._notifyDrainWaiters();
      };
      this._stream.once("drain", clearStream);
      this._stream.once("error", clearStream);
      this._stream.once("close", clearStream);
    }
    return ok;
  }

  _notifyDrainWaiters() {
    if (!this._streamBackpressured && !this._logBackpressured && this._drainWaiters.length > 0) {
      const waiters = this._drainWaiters.splice(0);
      for (const resolve of waiters) resolve();
    }
  }

  clearBackpressure() {
    this._streamBackpressured = false;
    this._logBackpressured = false;
    const waiters = this._drainWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  needsDrain() {
    return this._streamBackpressured || this._logBackpressured;
  }

  waitForDrain(timeoutMs = 250) {
    if (!this.needsDrain()) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this._streamBackpressured = false;
        this._logBackpressured = false;
        done();
      }, timeoutMs);
      this._drainWaiters.push(done);
    });
  }

  _writeLogFile(tag, line, ts) {
    if (this._logStream && !this._logStream.destroyed && !this._logStream.writableEnded) {
      try {
        const ok = this._logStream.write(`${ts} ${tag} ${line}\n`);
        if (ok === false && !this._logBackpressured && typeof this._logStream.once === "function") {
          this._logBackpressured = true;
          const clearLog = () => {
            this._logBackpressured = false;
            this._notifyDrainWaiters();
          };
          this._logStream.once("drain", clearLog);
          this._logStream.once("error", clearLog);
          this._logStream.once("close", clearLog);
        }
      } catch (err) {
        this.disableLogStream(err.message);
      }
    }
  }

  writeLine(service, line, forceVisible = false) {
    const ts = formatTimestamp();
    const rawTag = `[${service.padEnd(this._padWidth, " ")}]`;
    this._writeLogFile(rawTag, line, ts);

    if (this._bufferMode === "group" && !forceVisible) {
      if (this._serviceVisible(service)) {
        const lineBytes = Buffer.byteLength(line, "utf8") + 32;
        let curBytes = this._bufferedBytes.get(service) || 0;
        let buf = this._buffered.get(service);
        if (buf && (curBytes + lineBytes > this._bufferMaxBytes || buf.length >= this._bufferLimit)) {
          this.flushService(service);
          curBytes = 0;
          buf = null;
        }
        if (lineBytes >= this._bufferMaxBytes) {
          this._writeToStream(`${this._formatServiceLine(service, line, ts)}\n`);
        } else {
          if (!buf) {
            buf = [];
            this._buffered.set(service, buf);
          }
          buf.push({ ts, line });
          this._bufferedBytes.set(service, curBytes + lineBytes);
          if (buf.length >= this._bufferLimit) {
            this.flushService(service);
          }
        }
      }
      return;
    }

    if (forceVisible || this._serviceVisible(service)) {
      this._writeToStream(`${this._formatServiceLine(service, line, ts)}\n`);
    }
  }

  flushService(service) {
    const entries = this._buffered.get(service);
    this._bufferedBytes.delete(service);
    if (!entries || entries.length === 0) return;
    this._buffered.delete(service);
    for (const { ts, line } of entries) {
      this._writeToStream(`${this._formatServiceLine(service, line, ts)}\n`);
    }
  }

  writeSystem(message, colorCode = CYAN) {
    const ts = formatTimestamp();
    this._writeLogFile("[devup]", message, ts);
    const tsPrefix = this._timestamps ? `${style(ts, DIM, { enabled: this._useColor })} ` : "";
    const tag = style("[devup]", BOLD, colorCode, { enabled: this._useColor });
    this._writeToStream(`${tsPrefix}${tag} ${message}\n`);
  }

  writeDebug(message) {
    if (!this._verbose) return;
    this.writeSystem(`[debug] ${redactText(message)}`, DIM);
  }
}

export function expandDependencies(config, initialTargets) {
  const ordered = [];
  const state = new Map(); // 0=unvisited, 1=visiting, 2=done

  function visit(name, trail) {
    const current = state.get(name) || 0;
    if (current === 2) return;
    if (current === 1) {
      const cycle = [...trail, name].join(" -> ");
      throw new Error(`Circular task dependency detected: ${cycle}`);
    }
    if (!Object.hasOwn(config.tasks, name)) {
      const err = new Error(`Task '${name}' referenced in depends_on was not found.`);
      err.code = "ERR_UNKNOWN_DEPENDENCY";
      throw err;
    }
    state.set(name, 1);
    for (const dep of config.tasks[name].dependsOn) {
      visit(dep, [...trail, name]);
    }
    state.set(name, 2);
    ordered.push(name);
  }

  for (const target of initialTargets) {
    visit(target, []);
  }
  return ordered;
}

function loadWorkspaceDotenv(config, opts) {
  const merged = {};
  const warnings = [];

  if (opts.dotenv && config.autoEnv) {
    const defaultEnv = join(config.root, ".env");
    if (isFile(defaultEnv)) {
      const loaded = loadEnvFiles([defaultEnv], config.root, false);
      Object.assign(merged, loaded.env);
      warnings.push(...loaded.warnings);
    }
  }

  const explicitFiles = [...config.envFiles, ...opts.extraEnvFiles];
  if (explicitFiles.length > 0) {
    const loaded = loadEnvFiles(explicitFiles, config.root, true);
    Object.assign(merged, loaded.env);
    warnings.push(...loaded.warnings);
  }

  return { env: merged, warnings };
}

function buildTaskEnv(config, task, workspaceDotenv) {
  const env = { ...process.env };
  if (!Object.hasOwn(env, "PYTHONUNBUFFERED")) {
    env.PYTHONUNBUFFERED = "1";
  }
  for (const [k, v] of Object.entries(workspaceDotenv)) {
    if (!Object.hasOwn(env, k)) {
      env[k] = v;
    }
  }
  Object.assign(env, config.env);

  const warnings = [];
  if (task.envFiles && task.envFiles.length > 0) {
    const loaded = loadEnvFiles(task.envFiles, task.cwd || config.root, true);
    Object.assign(env, loaded.env);
    warnings.push(...loaded.warnings);
  }
  Object.assign(env, task.env);
  return { env, warnings };
}

function createDeferred() {
  let resolved = false;
  let resolveFn;
  const promise = new Promise((res) => {
    resolveFn = () => {
      if (!resolved) {
        resolved = true;
        res();
      }
    };
  });
  return {
    promise,
    isSet: () => resolved,
    set: () => resolveFn(),
  };
}

function printSummary(writer, results, useColor, interrupted) {
  if (results.length === 0) return;
  const parts = results.map((res) => {
    let badge;
    if (res.status === "ok") {
      badge = style("OK", GREEN, { enabled: useColor });
    } else if (res.status === "stopped") {
      badge = style("STOPPED", YELLOW, { enabled: useColor });
    } else if (res.status === "skipped") {
      badge = style("SKIPPED", YELLOW, { enabled: useColor });
    } else {
      badge = style(`FAIL(${res.exitCode})`, RED, { enabled: useColor });
    }
    return `${res.name}:${badge}`;
  });

  const header = interrupted ? "Interrupted" : "Summary";
  writer.writeSystem(`${header}: ${parts.join(" | ")}`, CYAN);
}

function expandFilterNames(config, rawItems) {
  const expanded = new Set();
  for (const item of rawItems) {
    for (const part of String(item).split(",")) {
      const name = part.trim();
      if (!name) continue;
      if (Object.hasOwn(config.groups, name)) {
        for (const member of config.groups[name]) expanded.add(member);
      } else {
        expanded.add(name);
      }
    }
  }
  return expanded;
}

function splitCommandTokens(cmd) {
  const tokens = [];
  let current = "";
  let quote = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function missingExecutableHint(task, root) {
  const tokens = splitCommandTokens(task.command);
  if (tokens.length === 0) return null;
  const head = tokens[0];
  if (!head || SHELL_BUILTINS.has(head.toLowerCase()) || head.includes("=")) return null;
  if (head.includes("/") || head.includes("\\")) {
    const target = isAbsolute(head) ? head : join(task.cwd || root, head);
    if (!pathExists(target)) {
      return `Executable '${head}' not found for task '${task.name}' (command: \`${task.command}\`, cwd: ${task.cwd || root}, repo: ${root}).`;
    }
    return null;
  }
  if (!which(head)) {
    return `Executable '${head}' not found on PATH for task '${task.name}' (command: \`${task.command}\`, repo: ${root}). Install '${head}' or run \`devup doctor\`.`;
  }
  return null;
}

export async function runTasks(config, targets, options = {}, stream = process.stdout, abortSignal = null) {
  const opts = {
    failFast: null,
    shutdownTimeout: null,
    timestamps: false,
    prefix: true,
    color: null,
    dryRun: false,
    dotenv: true,
    extraEnvFiles: [],
    portCheck: true,
    strictPorts: null,
    watch: false,
    watchInterval: 0.4,
    only: [],
    exclude: [],
    bufferMode: "line",
    groupBufferLimit: DEFAULT_GROUP_BUFFER_LIMIT,
    groupBufferMaxBytes: DEFAULT_GROUP_BUFFER_MAX_BYTES,
    saveLogs: null,
    verbose: false,
    ...options,
  };

  const out = stream || process.stdout;
  const useColor = supportsColor(out, opts.color);
  const failFast = opts.failFast === null ? config.failFast : opts.failFast;
  const strictPorts = opts.strictPorts === null ? config.strictPorts : opts.strictPorts;
  const shutdownTimeout =
    opts.shutdownTimeout === null ? config.shutdownTimeout : opts.shutdownTimeout;

  const orderedNames = expandDependencies(config, targets);
  if (orderedNames.length === 0) return [];

  const onlySet = opts.only && opts.only.length > 0 ? expandFilterNames(config, opts.only) : null;
  const excludeSet =
    opts.exclude && opts.exclude.length > 0 ? expandFilterNames(config, opts.exclude) : new Set();

  let logStream = null;
  let logOpenError = null;
  if (opts.saveLogs && !opts.dryRun) {
    try {
      mkdirSync(dirname(opts.saveLogs), { recursive: true });
      logStream = createWriteStream(opts.saveLogs, { flags: "a", encoding: "utf8" });
      await new Promise((resolve, reject) => {
        const onOpen = () => {
          logStream.off("error", onErr);
          resolve();
        };
        const onErr = (err) => {
          logStream.off("open", onOpen);
          reject(err);
        };
        logStream.once("open", onOpen);
        logStream.once("error", onErr);
      });
    } catch (err) {
      logOpenError = `Failed to open log file '${opts.saveLogs}': ${err.message}`;
      if (logStream) {
        try {
          logStream.destroy();
        } catch {
          // Ignore
        }
        logStream = null;
      }
      out.write(`${style(`[devup] ${logOpenError}`, RED, { enabled: useColor })}\n`);
      return orderedNames.map((name) =>
        createTaskResult({
          name,
          exitCode: 1,
          durationSeconds: 0.0,
          status: "error",
          error: logOpenError,
        })
      );
    }
  }

  const debugEnv = String(process.env.DEVUP_DEBUG || "").toLowerCase();
  const verbose = Boolean(opts.verbose || debugEnv === "1" || debugEnv === "true" || debugEnv === "yes");

  const padWidth = Math.min(24, Math.max(...orderedNames.map((n) => n.length)));
  const colors = assignServiceColors(orderedNames, useColor);
  const writer = new OutputWriter(out, colors, padWidth, useColor, opts.timestamps, opts.prefix, {
    onlyServices: onlySet,
    excludeServices: excludeSet,
    bufferMode: opts.bufferMode,
    groupBufferLimit: opts.groupBufferLimit,
    groupBufferMaxBytes: opts.groupBufferMaxBytes,
    logStream,
    verbose,
  });

  if (logStream) {
    logStream.on("error", (err) => {
      writer.disableLogStream(err.message);
    });
  }

  for (const ev of config.debugEvents || []) {
    writer.writeDebug(ev);
  }
  writer.writeDebug(
    `execution plan: targets=[${orderedNames.join(", ")}], buffer=${opts.bufferMode}, failFast=${failFast}`,
  );

  if (opts.dryRun) {
    writer.writeSystem(`Dry run execution plan (${orderedNames.length} task(s)):`, CYAN);
    const results = [];
    for (const name of orderedNames) {
      const task = config.tasks[name];
      const depsNote =
        task.dependsOn.length > 0 ? ` (after: ${task.dependsOn.join(", ")})` : "";
      const cwdNote = ` @ ${task.cwd || config.root}`;
      writer.writeLine(name, `${task.command}${depsNote}${cwdNote}`, true);
      results.push(createTaskResult({ name, exitCode: 0, durationSeconds: 0.0, status: "ok" }));
    }
    return results;
  }

  const workspaceEnvLoaded = loadWorkspaceDotenv(config, opts);
  const workspaceDotenv = workspaceEnvLoaded.env;
  const envKeys = Object.keys(workspaceDotenv).sort();
  if (envKeys.length > 0) {
    writer.writeDebug(`loaded ${envKeys.length} env key(s) from root/workspace .env files: ${envKeys.join(", ")}`);
  }
  for (const warn of workspaceEnvLoaded.warnings) {
    writer.writeSystem(warn, YELLOW);
  }

  if (opts.portCheck) {
    writer.writeDebug(`running pre-flight port check across ${orderedNames.length} task(s)`);
    const conflicts = await checkTaskPorts(config.tasks, orderedNames);
    if (conflicts.length > 0) {
      for (const conflict of conflicts) {
        writer.writeSystem(
          `Port ${strictPorts ? "error" : "warning"} (${conflict.taskName}): ${conflict.reason}`,
          strictPorts ? RED : YELLOW
        );
      }
      if (strictPorts) {
        if (logStream) await new Promise((r) => logStream.end(r));
        const conflictByTask = new Map(conflicts.map((c) => [c.taskName, c]));
        return orderedNames.map((name) => {
          const c = conflictByTask.get(name);
          return createTaskResult({
            name,
            exitCode: c ? 2 : 1,
            durationSeconds: 0.0,
            status: c ? "error" : "skipped",
            error: c ? c.reason : null,
          });
        });
      }
    }
  }

  const readyGates = Object.fromEntries(orderedNames.map((n) => [n, createDeferred()]));
  const depFailed = Object.fromEntries(orderedNames.map((n) => [n, false]));
  const readyRegexes = Object.fromEntries(
    orderedNames.map((n) => [
      n,
      config.tasks[n].readyPattern ? new RegExp(config.tasks[n].readyPattern) : null,
    ])
  );

  let stopRequested = Boolean(abortSignal?.aborted);
  let forceKillRequested = false;
  let interrupted = false;
  const activeProcs = new Map();
  const resultsMap = new Map();
  const stopPromises = [];

  async function stopAll(reason, force = false) {
    stopRequested = true;
    if (force) forceKillRequested = true;
    const snapshot = [...activeProcs.values()];
    if (snapshot.length > 0 && reason) {
      writer.writeSystem(reason, YELLOW);
    }
    await Promise.all(
      snapshot.map((managed) => terminateManagedProcess(managed, shutdownTimeout, force))
    );
    for (const gate of Object.values(readyGates)) {
      gate.set();
    }
  }

  const onAbort = () => {
    const p = stopAll("Stopped — shutting down running services...", false);
    stopPromises.push(p);
  };
  if (abortSignal) {
    abortSignal.addEventListener("abort", onAbort, { once: true });
  }

  const handleSignal = () => {
    if (!interrupted) {
      interrupted = true;
      stopRequested = true;
      stopPromises.push(stopAll("Interrupt received — stopping running services...", false));
    } else {
      forceKillRequested = true;
      stopPromises.push(stopAll("Second interrupt — force killing remaining services...", true));
    }
  };

  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  writer.writeSystem(`Starting ${orderedNames.length} task(s): ${orderedNames.join(", ")}`, CYAN);

  async function runOne(name) {
    const task = config.tasks[name];

    for (const dep of task.dependsOn) {
      while (!readyGates[dep].isSet() && !stopRequested) {
        await Promise.race([readyGates[dep].promise, sleep(100)]);
      }
      if (stopRequested || depFailed[dep]) {
        depFailed[name] = true;
        readyGates[name].set();
        resultsMap.set(
          name,
          createTaskResult({
            name,
            exitCode: 1,
            durationSeconds: 0.0,
            status: "skipped",
            error: `Skipped because dependency '${dep}' did not become ready.`,
          })
        );
        writer.writeLine(
          name,
          style(`skipped (dependency '${dep}' failed or stopped)`, YELLOW, { enabled: useColor })
        );
        return;
      }
    }

    if (stopRequested) {
      depFailed[name] = true;
      readyGates[name].set();
      resultsMap.set(name, createTaskResult({ name, exitCode: 0, durationSeconds: 0.0, status: "skipped" }));
      return;
    }

    const isWatched = opts.watch || task.watchEnabled;
    const watchDir = task.cwd || config.root;
    const watchPatterns = task.watch && task.watch.length > 0 ? task.watch : null;
    let snap = isWatched ? snapshotTree(watchDir, watchPatterns) : new Map();

    const builtEnv = buildTaskEnv(config, task, workspaceDotenv);
    let env = builtEnv.env;
    for (const warn of builtEnv.warnings) {
      writer.writeLine(name, style(warn, YELLOW, { enabled: useColor }));
    }

    while (true) {
      const startMs = Date.now();
      if (stopRequested) {
        depFailed[name] = true;
        readyGates[name].set();
        resultsMap.set(name, createTaskResult({ name, exitCode: 0, durationSeconds: 0.0, status: "skipped" }));
        return;
      }

      let managed;
      try {
        managed = spawnManagedProcess(task.command, task.cwd || config.root, env);
      } catch (err) {
        depFailed[name] = true;
        readyGates[name].set();
        resultsMap.set(
          name,
          createTaskResult({
            name,
            exitCode: 127,
            durationSeconds: (Date.now() - startMs) / 1000,
            status: "error",
            error: err.message,
          })
        );
        writer.writeLine(name, style(`failed to start: ${err.message}`, RED, { enabled: useColor }));
        if (failFast && !isWatched) {
          await stopAll(`Task '${name}' failed to start — stopping other services...`, false);
        }
        return;
      }

      activeProcs.set(name, managed);

      const pattern = readyRegexes[name];
      const hasNetworkProbe = Boolean(task.readyUrl || task.readyTcp);
      const hasReadiness = pattern !== null || hasNetworkProbe;
      let patternOk = pattern === null;
      let probeOk = !hasNetworkProbe;
      let attemptDone = false;
      let readinessTimedOut = false;

      const maybeMarkReady = () => {
        if (patternOk && probeOk && !readyGates[name].isSet()) {
          readyGates[name].set();
        }
      };

      const handleOutputStream = (readable) => {
        if (!readable) return Promise.resolve();
        return new Promise((resolve) => {
          const decoder = new StringDecoder("utf8");
          let pending = "";
          let closed = false;

          const emitLine = (line) => {
            writer.writeLine(name, line);
            if (pattern !== null && !patternOk && pattern.test(line)) {
              patternOk = true;
              maybeMarkReady();
            }
          };

          const drainPending = () => {
            while (true) {
              const nl = pending.indexOf("\n");
              if (nl !== -1) {
                emitLine(pending.slice(0, nl).replace(/\r$/, ""));
                pending = pending.slice(nl + 1);
              } else if (pending.length >= MAX_LINE_CHARS) {
                emitLine(pending.slice(0, MAX_LINE_CHARS));
                pending = pending.slice(MAX_LINE_CHARS);
              } else {
                break;
              }
            }
          };

          const finish = () => {
            if (closed) return;
            closed = true;
            pending += decoder.end();
            drainPending();
            if (pending) {
              emitLine(pending.replace(/\r$/, ""));
              pending = "";
            }
            resolve();
          };

          readable.on("data", (chunk) => {
            pending += typeof chunk === "string" ? chunk : decoder.write(chunk);
            drainPending();
            if (writer.needsDrain() && typeof readable.pause === "function") {
              readable.pause();
              writer.waitForDrain().then(() => {
                try {
                  if (!closed && typeof readable.resume === "function") readable.resume();
                } catch {
                  // Ignore if already closed
                }
              });
            }
          });
          readable.once("end", finish);
          readable.once("close", finish);
          readable.once("error", finish);
        });
      };

      const stdoutDone = handleOutputStream(managed.proc.stdout);
      const stderrDone = handleOutputStream(managed.proc.stderr);

      const readinessMonitor = async () => {
        if (!hasReadiness) return;
        const deadlineMs = startMs + task.readyTimeout * 1000;
        const netDesc = [
          task.readyTcp ? `tcp://${task.readyTcp}` : null,
          task.readyUrl || null,
        ]
          .filter(Boolean)
          .join(" & ");
        let probeAnnounced = !hasNetworkProbe;

        while (!stopRequested && !attemptDone) {
          if (hasNetworkProbe && !probeOk) {
            const tcpOk = task.readyTcp ? await probeTcp(task.readyTcp) : true;
            const httpOk = task.readyUrl ? await probeHttp(task.readyUrl) : true;
            if (tcpOk && httpOk) {
              probeOk = true;
              if (!probeAnnounced) {
                probeAnnounced = true;
                writer.writeLine(name, style(`ready (${netDesc})`, GREEN, { enabled: useColor }));
              }
            }
          }
          if (patternOk && probeOk) {
            maybeMarkReady();
            return;
          }
          if (Date.now() >= deadlineMs) {
            readinessTimedOut = true;
            depFailed[name] = true;
            const pendingParts = [];
            if (hasNetworkProbe && !probeOk) {
              if (task.readyTcp) pendingParts.push(`tcp://${task.readyTcp}`);
              if (task.readyUrl) pendingParts.push(task.readyUrl);
            }
            if (pattern !== null && !patternOk) {
              pendingParts.push(`pattern /${task.readyPattern}/`);
            }
            const targetsDesc = pendingParts.join(" & ") || "readiness";
            writer.writeLine(
              name,
              style(
                `readiness check timed out after ${task.readyTimeout.toFixed(1)}s (${targetsDesc})`,
                RED,
                { enabled: useColor }
              )
            );
            readyGates[name].set();
            if (failFast && !isWatched && !stopRequested) {
              await stopAll(
                `Task '${name}' readiness check timed out — stopping remaining services...`,
                false
              );
            } else {
              await terminateManagedProcess(managed, shutdownTimeout);
            }
            return;
          }
          await sleep(pattern !== null && probeOk ? 50 : 150);
        }
      };

      const probePromise = readinessMonitor();

      let restartRequested = false;
      const watchIntervalMs = Math.max(50, Math.round(opts.watchInterval * 1000));
      let nextWatchPoll = Date.now() + watchIntervalMs;
      let nextDescPoll = Date.now() + 200;

      while (!managed.exited) {
        const now = Date.now();
        if (process.platform === "win32" && now >= nextDescPoll) {
          nextDescPoll = now + 500;
          scheduleDescendantSnapshot(managed);
        }
        if (stopRequested) {
          await terminateManagedProcess(managed, shutdownTimeout, forceKillRequested);
          break;
        }
        if (isWatched && now >= nextWatchPoll) {
          nextWatchPoll = now + watchIntervalMs;
          const newSnap = snapshotTree(watchDir, watchPatterns);
          const changed = diffSnapshots(snap, newSnap);
          if (changed) {
            await sleep(150);
            snap = snapshotTree(watchDir, watchPatterns);
            writer.writeSystem(`Change detected in ${changed.name} — restarting '${name}'...`, CYAN);
            restartRequested = true;
            await terminateManagedProcess(managed, shutdownTimeout);
            break;
          }
        }
        await Promise.race([managed.exitPromise, sleep(50)]);
      }

      attemptDone = true;
      writer.clearBackpressure();
      await Promise.all([
        probePromise,
        Promise.race([stdoutDone, sleep(1000)]),
        Promise.race([stderrDone, sleep(1000)]),
      ]);

      activeProcs.delete(name);
      if (stopRequested) {
        await terminateManagedProcess(managed, shutdownTimeout, forceKillRequested);
      }

      let exitCode = managed.exitCode !== null ? managed.exitCode : 1;
      const duration = (Date.now() - startMs) / 1000;
      const readinessSatisfied = patternOk && probeOk;

      if (restartRequested && !stopRequested) {
        writer.flushService(name);
        env = buildTaskEnv(config, task, workspaceDotenv).env;
        continue;
      }

      let status;
      let earlyReadinessExit = false;
      let rawExitCode = exitCode;
      if (readinessTimedOut) {
        status = "failed";
        exitCode = exitCode !== 0 ? exitCode : 1;
        depFailed[name] = true;
      } else if (interrupted || (stopRequested && exitCode !== 0)) {
        status = "stopped";
        if (!readyGates[name].isSet()) {
          depFailed[name] = true;
        }
      } else if (hasReadiness && !readinessSatisfied) {
        earlyReadinessExit = true;
        status = "failed";
        rawExitCode = exitCode;
        exitCode = exitCode !== 0 ? exitCode : 1;
        if (!isWatched) {
          depFailed[name] = true;
        }
      } else if (exitCode === 0) {
        status = "ok";
      } else {
        status = "failed";
        if (!isWatched) {
          depFailed[name] = true;
        }
      }

      writer.flushService(name);
      if (!isWatched || stopRequested || status === "ok") {
        readyGates[name].set();
      }
      resultsMap.set(
        name,
        createTaskResult({
          name,
          exitCode,
          durationSeconds: duration,
          status,
        })
      );

      if (status === "ok") {
        writer.writeLine(
          name,
          style(`exited with code 0 (${duration.toFixed(2)}s)`, GREEN, { enabled: useColor }),
          true
        );
      } else if (status === "stopped") {
        writer.writeLine(
          name,
          style(`stopped (${duration.toFixed(2)}s)`, YELLOW, { enabled: useColor }),
          true
        );
      } else {
        const exitNote = earlyReadinessExit
          ? `exited with code ${rawExitCode} before becoming ready (${duration.toFixed(2)}s)`
          : `exited with code ${exitCode} (${duration.toFixed(2)}s)`;
        writer.writeLine(
          name,
          style(
            `${exitNote} — cmd: \`${task.command}\` @ ${task.cwd || config.root}`,
            RED,
            { enabled: useColor }
          ),
          true
        );
        const hint = missingExecutableHint(task, config.root);
        if (hint) {
          writer.writeLine(name, style(hint, YELLOW, { enabled: useColor }), true);
        }
        if (failFast && !isWatched && !stopRequested) {
          await stopAll(
            `Task '${name}' exited with code ${exitCode} — stopping remaining services...`,
            false
          );
        }
      }

      if (!isWatched || stopRequested) {
        if (!readyGates[name].isSet()) {
          depFailed[name] = true;
          readyGates[name].set();
        }
        break;
      }

      writer.writeLine(name, style("watching for file changes...", DIM, { enabled: useColor }));
      while (!stopRequested) {
        await sleep(watchIntervalMs);
        if (stopRequested) break;
        const newSnap = snapshotTree(watchDir, watchPatterns);
        const changed = diffSnapshots(snap, newSnap);
        if (changed) {
          await sleep(150);
          snap = snapshotTree(watchDir, watchPatterns);
          writer.writeSystem(`Change detected in ${changed.name} — restarting '${name}'...`, CYAN);
          env = buildTaskEnv(config, task, workspaceDotenv).env;
          break;
        }
      }

      if (stopRequested) break;
    }
  }

  try {
    await Promise.all(orderedNames.map((name) => runOne(name)));
    await Promise.all(stopPromises);
  } finally {
    process.off("SIGINT", handleSignal);
    process.off("SIGTERM", handleSignal);
    if (abortSignal) {
      abortSignal.removeEventListener("abort", onAbort);
    }
  }

  const orderedResults = orderedNames
    .filter((name) => resultsMap.has(name))
    .map((name) => resultsMap.get(name));
  printSummary(writer, orderedResults, useColor, interrupted);
  if (logStream && !logStream.destroyed) {
    await new Promise((resolve) => {
      logStream.once("error", resolve);
      logStream.end(resolve);
    });
  }
  return orderedResults;
}
