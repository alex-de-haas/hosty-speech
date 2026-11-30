import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { link, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { DEFAULT_MODEL, MODELS } from "../src/catalog.js";
import { Downloads } from "../src/downloads.js";
import type { NativeEngine } from "../src/engine.js";
import type { EngineStatus, LoadOptions } from "../src/native-types.js";
import { cleanModels } from "../src/model-cleanup.js";
import { SpeechService } from "../src/service.js";

const payload = Buffer.from("synthetic model fixture");
const model = { ...MODELS.find(model => model.id === DEFAULT_MODEL)!, bytes: payload.length,
  sha256: createHash("sha256").update(payload).digest("hex") };
class Engine extends EventEmitter {
  current: EngineStatus = { phase: "idle", modelId: null, backend: null, device: null, busy: false };
  status() { return this.current; }
  async devices() { return []; }
  async load(options: LoadOptions) {
    assert.deepEqual(await readFile(options.modelPath), payload);
    this.current = { ...this.current, phase: "ready", modelId: options.modelId, backend: "cpu" };
  }
  async unload() { this.current = { ...this.current, phase: "idle", modelId: null }; }
  async close() {}
}
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "speech-recovery-"));
  const data = join(root, "data"), cache = join(root, "cache");
  await mkdir(data);
  const opened: SpeechService[] = [];
  t.after(async () => { for (const service of opened) await service.close(); await rm(root, { recursive: true, force: true }); });
  const boot = async (fetcher: typeof fetch, retryDelays = [2, 4]) => {
    const downloads = new Downloads(join(cache, "models"), [model], fetcher);
    const service = new SpeechService(data, cache, new Engine() as unknown as NativeEngine, downloads, retryDelays);
    opened.push(service);
    await service.initialize();
    return service;
  };
  return { data, cache, boot };
}
async function observe(service: SpeechService, done: () => boolean) {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 5_000);
  try {
    while (!done()) await once(service, "change", { signal: deadline.signal });
  } finally { clearTimeout(timer); }
}
const response = () => new Response(payload, { headers: { "Content-Length": String(payload.length) } });

test("cache loss restores explicit installation from the pinned source, verifies the replacement and reactivates the selection", async t => {
  const { boot, cache } = await fixture(t);
  let calls = 0;
  const fresh = await boot(async url => { assert.equal(String(url), model.url); calls++; return response(); });
  assert.equal(calls, 0);
  await fresh.installations.download(model.id);
  await observe(fresh, () => fresh.capabilities().ready);
  assert.equal(calls, 1);
  await fresh.close();
  const offline = await boot(async () => { calls++; throw new Error("Offline"); });
  assert.equal(offline.capabilities().ready, true);
  assert.equal(calls, 1);
  await offline.close();

  await rm(cache, { recursive: true });
  let attempts = 0;
  const recovered = await boot(async url => {
    assert.equal(String(url), model.url);
    attempts++;
    return attempts === 1 ? new Response(Buffer.alloc(payload.length)) : response();
  });
  await observe(recovered, () => recovered.capabilities().ready);
  assert.equal(attempts, 2);
  assert.deepEqual(recovered.installations.state().wanted, [model.id]);
  assert.deepEqual(await readFile(recovered.downloads.path(model.id)), payload);
  await assert.rejects(stat(recovered.downloads.path(model.id) + ".download"), { code: "ENOENT" });
  await recovered.removeModel(model.id);
  assert.deepEqual(recovered.installations.state().wanted, []);
  await recovered.close();
  const uninstalled = await boot(async () => { attempts++; return response(); });
  assert.equal(uninstalled.capabilities().ready, false);
  assert.equal(attempts, 2);
});

test("legacy verified weights are adopted offline; a missing legacy selection needs an explicit decision", async t => {
  const { data, cache, boot } = await fixture(t);
  await writeFile(join(data, "settings.json"), JSON.stringify({ revision: 4, settings: { modelId: model.id, backend: "cpu" } }));
  let calls = 0;
  const fetcher = async () => { calls++; return response(); };
  const missing = await boot(fetcher);
  assert.equal(calls, 0);
  assert.equal(missing.installations.state().legacyMissing, model.id);
  await missing.installations.cancel(model.id);
  assert.equal(missing.installations.state().legacyMissing, null);
  await missing.close();
  const restarted = await boot(fetcher);
  assert.equal(restarted.installations.state().legacyMissing, null);
  assert.equal(calls, 0);
  await restarted.close();
  await rm(join(data, "model-installations.json"));
  const dir = join(cache, "models");
  const file = new Downloads(dir, [model]).path(model.id);
  await writeFile(file, payload);
  const adopted = await boot(fetcher);
  assert.deepEqual(adopted.installations.state().wanted, [model.id]);
  assert.equal(adopted.capabilities().ready, true);
  assert.equal(calls, 0);
});

test("an unavailable source exhausts bounded retries and cancellation prevents further recovery after restart", async t => {
  const { data, boot } = await fixture(t);
  await writeFile(join(data, "model-installations.json"), JSON.stringify({ version: 1, wanted: [model.id], removing: [], legacyMissing: null }));
  let calls = 0;
  const service = await boot(async () => { calls++; return new Response(null, { status: 503 }); });
  await observe(service, () => calls === 3 && service.downloads.state()[model.id]?.state === "failed" && !service.installations.state().retryAt[model.id]);
  assert.equal(calls, 3);
  assert.equal(service.capabilities().ready, false);
  assert.match(service.downloads.state()[model.id]?.error ?? "", /unavailable/);
  await service.installations.cancel(model.id);
  await service.close();
  const offline = await boot(async () => { calls++; return response(); });
  assert.equal(calls, 3);
  assert.equal(offline.installations.state().wanted.length, 0);
});

test("a crash after saving uninstall intent completes deletion before any native load", async t => {
  const { data, cache, boot } = await fixture(t);
  await writeFile(join(data, "model-installations.json"), JSON.stringify({ version: 1, wanted: [], removing: [model.id], legacyMissing: null }));
  const dir = join(cache, "models"), file = new Downloads(dir, [model]).path(model.id);
  await mkdir(dir, { recursive: true });
  await writeFile(file, payload);
  const service = await boot(async () => { throw new Error("Unexpected download"); });
  assert.equal(service.capabilities().ready, false);
  assert.equal(service.downloads.isInstalled(model.id), false);
  assert.deepEqual(JSON.parse(await readFile(join(data, "model-installations.json"), "utf8")).removing, []);
  await assert.rejects(stat(file), { code: "ENOENT" });
});

test("shutdown during transfer keeps intent and the next startup recovers the selected model", async t => {
  const { data, boot } = await fixture(t);
  await writeFile(join(data, "model-installations.json"), JSON.stringify({ version: 1, wanted: [model.id], removing: [], legacyMissing: null }));
  let entered!: () => void;
  const downloading = new Promise<void>(resolve => { entered = resolve; });
  const interrupted = await boot(async (_url, init) => {
    entered();
    const signal = init!.signal!;
    await once(signal, "abort", { signal: AbortSignal.timeout(2_000) });
    throw signal.reason;
  });
  await downloading;
  await assert.rejects(preview(interrupted), { status: 409, code: "storage_busy" });
  await interrupted.close();
  assert.deepEqual(interrupted.installations.state().wanted, [model.id]);
  await assert.rejects(stat(interrupted.downloads.path(model.id) + ".download"), { code: "ENOENT" });
  const next = await boot(async () => response());
  await observe(next, () => next.capabilities().ready);
  assert.deepEqual(await readFile(next.downloads.path(model.id)), payload);
});

const actor = { userId: "admin", principalId: "shell", hostRole: "host.admin", resourceIds: ["speech-models", "recoverable"] };
const review = { groupId: "speech-models", mode: "recoverable", installationId: "fixture-install" };
const authorize = async () => actor;
async function preview(service: SpeechService) {
  const result = await cleanModels(service, "preview", review, actor, authorize);
  assert.ok("eligibleFiles" in result);
  return result;
}

test("confirmed eviction unloads the one idle selected model, preserves settings and wanted IDs, and replays after verified recovery", async t => {
  const { data, cache, boot } = await fixture(t);
  const settings = { revision: 8, settings: { modelId: model.id, backend: "cpu", recordingLimitSeconds: 45 } };
  await writeFile(join(data, "settings.json"), JSON.stringify(settings));
  let requests = 0;
  const fetcher = async () => { requests++; return response(); };
  const first = await boot(fetcher);
  await first.installations.download(model.id);
  await observe(first, () => first.capabilities().ready && !first.weightsBusy);
  const file = first.downloads.path(model.id);
  const partial = file + ".download";
  await writeFile(partial, "unowned partial fixture");
  await writeFile(join(cache, "models", "manual.gguf"), "unowned model");
  const approved = await preview(first);
  assert.equal(approved.eligibleFiles, 1);
  assert.equal(approved.eligibleBytes, payload.length);
  assert.equal(first.capabilities().ready, true);
  const input = { ...review, requestId: randomUUID(), planDigest: approved.planDigest };
  await assert.rejects(cleanModels(first, "apply", { ...input, mode: "cache" }, actor, authorize), { code: "storage_group_invalid" });
  const engine = first.engine as unknown as Engine;
  engine.current.busy = true;
  await assert.rejects(preview(first), { status: 409, code: "storage_busy" });
  await assert.rejects(cleanModels(first, "apply", input, actor, authorize), { code: "storage_busy" });
  engine.current.busy = false;

  let release!: () => void, entered!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const unloading = new Promise<void>(resolve => { entered = resolve; });
  const unload = engine.unload.bind(engine);
  engine.unload = async () => { entered(); await hold; await unload(); };
  const pending = cleanModels(first, "apply", input, actor, authorize);
  await unloading;
  assert.deepEqual(await readFile(file), payload);
  await assert.rejects(first.transcribe(Buffer.alloc(0), "auto", new AbortController().signal), { code: "speech_not_ready" });
  assert.throws(() => first.activate({ revision: 8, modelId: model.id, backend: "cpu" }), { code: "speech_busy" });
  assert.throws(() => first.installations.download(model.id), { code: "storage_busy" });
  release();
  const outcome = await pending;
  assert.deepEqual(outcome, { groupId: "speech-models", requestId: input.requestId, removedFiles: 1, removedBytes: payload.length, skippedFiles: 0 });
  await assert.rejects(stat(file), { code: "ENOENT" });
  assert.equal(await readFile(partial, "utf8"), "unowned partial fixture");
  assert.equal(await readFile(join(cache, "models", "manual.gguf"), "utf8"), "unowned model");
  assert.equal(first.capabilities().ready, false);
  assert.deepEqual(first.installations.state().wanted, [model.id]);
  assert.deepEqual(JSON.parse(await readFile(join(data, "settings.json"), "utf8")), settings);
  assert.equal(requests, 1);
  await first.close();
  const recovered = await boot(fetcher);
  await observe(recovered, () => recovered.capabilities().ready && !recovered.weightsBusy);
  assert.equal(requests, 2);
  assert.deepEqual(await readFile(file), payload);
  assert.deepEqual(await cleanModels(recovered, "apply", input, actor, authorize), outcome);
  assert.deepEqual(await readFile(file), payload);
  assert.equal(recovered.capabilities().ready, true);
  await assert.rejects(cleanModels(recovered, "apply", { ...input, planDigest: "0".repeat(64) }, actor, authorize), { code: "storage_preview_changed" });
});

test("review excludes replaced, linked and unverified files and never removes newer contents", async t => {
  const { boot } = await fixture(t);
  const service = await boot(async () => response());
  await service.installations.download(model.id);
  await observe(service, () => service.capabilities().ready && !service.weightsBusy);
  const approved = await preview(service), file = service.downloads.path(model.id), original = file + ".old";
  await link(file, original);
  assert.equal((await preview(service)).eligibleFiles, 0);
  await rm(file);
  await symlink(original, file);
  assert.equal((await preview(service)).eligibleFiles, 0);
  await rm(file);
  await writeFile(file, payload);
  assert.equal((await preview(service)).eligibleFiles, 0);
  await assert.rejects(cleanModels(service, "apply", { ...review, requestId: randomUUID(), planDigest: approved.planDigest }, actor, authorize),
    { code: "storage_preview_changed" });
  assert.deepEqual(await readFile(file), payload);
  assert.deepEqual(await readFile(original), payload);
});

test("failed unload preserves the original and retained receipt; only exact originally reviewed files can be retried", async t => {
  const { boot } = await fixture(t), service = await boot(async () => response());
  await service.installations.download(model.id);
  await observe(service, () => service.capabilities().ready && !service.weightsBusy);
  const engine = service.engine as unknown as Engine, unload = engine.unload.bind(engine);
  engine.unload = async () => { throw new Error("no confirmed exit"); };
  const file = service.downloads.path(model.id);
  const input = { ...review, requestId: randomUUID(), planDigest: (await preview(service)).planDigest };
  await assert.rejects(cleanModels(service, "apply", input, actor, authorize), /no confirmed exit/);
  assert.deepEqual(await readFile(file), payload);
  assert.equal(service.downloads.isInstalled(model.id), true);
  await rename(file, file + ".old");
  await writeFile(file, payload);
  engine.unload = unload;
  assert.deepEqual(await cleanModels(service, "apply", input, actor, authorize), {
    groupId: "speech-models", requestId: input.requestId, removedFiles: 0, removedBytes: 0, skippedFiles: 1 });
  assert.deepEqual(await readFile(file), payload);
});

test("a SIGKILL after staging resumes the same receipt without touching the replacement restored on ordinary startup", { timeout: 10_000 }, async t => {
  const { boot, data, cache } = await fixture(t);
  const first = await boot(async () => response());
  await first.installations.download(model.id);
  await observe(first, () => first.capabilities().ready && !first.weightsBusy);
  const input = { ...review, requestId: randomUUID(), planDigest: (await preview(first)).planDigest };
  await first.close();

  const child = fork(new URL("./model-cleanup-crash-child.ts", import.meta.url), [data, cache, JSON.stringify(input), payload.toString()],
    { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => { child.kill("SIGKILL"); });
  const [code, signal] = await once(child, "exit");
  // Windows reports a self-issued SIGKILL as exit code 1 without a POSIX signal.
  assert.deepEqual([code, signal], process.platform === "win32" ? [1, null] : [null, "SIGKILL"]);
  const file = first.downloads.path(model.id), stage = join(cache, "models", ".cleanup-" + input.requestId, model.id);
  assert.deepEqual(await readFile(stage), payload);
  await assert.rejects(stat(file), { code: "ENOENT" });
  const reopened = await boot(async () => response());
  await observe(reopened, () => reopened.capabilities().ready && !reopened.weightsBusy);
  const expected = { groupId: "speech-models", requestId: input.requestId, removedFiles: 1, removedBytes: payload.length, skippedFiles: 0 };
  assert.deepEqual(await cleanModels(reopened, "apply", input, actor, authorize), expected);
  assert.deepEqual(await cleanModels(reopened, "apply", input, actor, authorize), expected);
  await assert.rejects(stat(stage), { code: "ENOENT" });
  assert.deepEqual(await readFile(file), payload);
  assert.equal(reopened.capabilities().ready, true);
});

test("same inode and restored mtime cannot preserve a review after a rewrite", async t => {
  const { boot, cache } = await fixture(t);
  const file = new Downloads(join(cache, "models"), [model]).path(model.id);
  await mkdir(join(cache, "models"), { recursive: true });
  await writeFile(file, payload);
  const mtime = new Date("2024-01-01T00:00:00Z");
  await utimes(file, mtime, mtime);
  const app = await boot(async () => { throw new Error("offline"); });
  const info = await stat(file, { bigint: true }), approved = await preview(app);
  assert.equal(approved.eligibleFiles, 1);
  await delay(5);
  await writeFile(file, Buffer.alloc(payload.length));
  await utimes(file, mtime, mtime);
  const after = await stat(file, { bigint: true });
  assert.equal(after.ino, info.ino);
  assert.equal(after.mtimeNs, info.mtimeNs);
  assert.notEqual(after.ctimeNs, info.ctimeNs);
  assert.equal((await preview(app)).eligibleFiles, 0);
  await assert.rejects(cleanModels(app, "apply", { ...review, requestId: randomUUID(), planDigest: approved.planDigest }, actor, authorize),
    { code: "storage_preview_changed" });
  assert.equal((await stat(file)).size, payload.length);
});

test("an unowned staging entry survives collision and the reviewed model stays available", async t => {
  const { boot, cache } = await fixture(t);
  const app = await boot(async () => response());
  await app.installations.download(model.id);
  await observe(app, () => app.capabilities().ready && !app.weightsBusy);
  const input = { ...review, requestId: randomUUID(), planDigest: (await preview(app)).planDigest };
  const dir = join(cache, "models", ".cleanup-" + input.requestId);
  await mkdir(dir);
  const foreign = join(dir, model.id);
  await symlink("externally-owned", foreign);
  await assert.rejects(cleanModels(app, "apply", input, actor, authorize), { code: "storage_preview_changed" });
  const { readlink } = await import("node:fs/promises");
  assert.equal(await readlink(foreign), "externally-owned");
  assert.deepEqual(await readFile(app.downloads.path(model.id)), payload);
  assert.equal(app.capabilities().ready, true);
});
