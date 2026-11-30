import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, opendir, readFile, rename, rmdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SpeechService } from "./service.js";
import { sameWeight, weightStamp, type WeightStamp } from "./downloads.js";
import { SpeechError } from "./errors.js";
import { modelById } from "./catalog.js";

export const modelGroup = "speech-models";
export type StorageAction = "preview" | "apply";
export type StorageInput = { installationId: string; groupId: string; mode: string; requestId?: string; planDigest?: string };
export type StorageActor = { userId: string; principalId: string; hostRole: string; resourceIds: string[] };
type Result = { groupId: string; requestId: string; removedFiles: number; removedBytes: number; skippedFiles: number };
type Receipt = { fingerprint: string; files: WeightStamp[]; staged: Record<string, WeightStamp>; result?: Result };
const hour = 3_600_000;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const changed = () => new SpeechError(409, "storage_preview_changed", "The model storage review changed or expired. Review it again.");

async function directory(path: string) {
  try { if (!(await lstat(path)).isDirectory()) throw changed(); return true; }
  catch (error) { if (missing(error)) return false; throw error; }
}
async function syncDirectory(path: string) {
  if (process.platform === "win32") return;
  const handle = await open(path, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}
async function save(path: string, receipt: Receipt) {
  const temporary = path + "." + randomUUID() + ".tmp";
  const file = await open(temporary, "wx", 0o600);
  try {
    try { await file.writeFile(JSON.stringify(receipt)); await file.sync(); } finally { await file.close(); }
    await rename(temporary, path);
    await syncDirectory(dirname(path));
  } finally { await unlink(temporary).catch(error => { if (!missing(error)) throw error; }); }
}
async function readReceipt(path: string): Promise<Receipt | null> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1 || info.size > 65_536) throw changed();
    const value = JSON.parse(await readFile(path, "utf8")) as Receipt;
    if (!value || !Array.isArray(value.files) || value.files.length > 256 || !value.staged || typeof value.staged !== "object" || !value.files.every(f =>
      f && modelById(f.id) && Number.isSafeInteger(f.bytes) && f.bytes >= 0 && typeof f.identity === "string" && typeof f.changeTime === "string")) throw changed();
    return value;
  } catch (error) { if (missing(error)) return null; throw error; }
}
async function makeRoom(journal: string) {
  let count = 0;
  for await (const entry of await opendir(journal)) {
    if (!entry.isFile() || !entry.name.endsWith(".json") || !uuid.test(entry.name.slice(0, -5))) continue;
    const path = join(journal, entry.name);
    if (Date.now() - (await lstat(path)).mtimeMs > 7 * 24 * hour) {
      const receipt = await readReceipt(path);
      if (receipt?.result && !receipt.files.length) { await unlink(path); continue; }
    }
    if (++count >= 1024) throw new SpeechError(429, "storage_budget_exceeded", "The model cleanup receipt limit was reached.");
  }
}

export async function cleanModels(service: SpeechService, action: StorageAction, input: StorageInput, actor: StorageActor, authorize: () => Promise<unknown>) {
  if (input.groupId !== modelGroup || input.mode !== "recoverable" || !input.installationId)
    throw new SpeechError(400, "storage_group_invalid", "Choose recoverable speech models.");
  const binding = [actor.userId, actor.principalId, input.installationId, modelGroup, input.mode];
  const epoch = Math.floor(Date.now() / hour);
  if (action === "preview") {
    if (service.weightsBusy) throw new SpeechError(409, "storage_busy", "Speech is busy. Review storage after the active operation finishes.");
    const files = await service.downloads.verifiedWeights();
    return { groupId: modelGroup, eligibleFiles: files.length, eligibleBytes: files.reduce((sum, f) => sum + f.bytes, 0), planDigest: digest([binding, epoch, files]) };
  }
  if (!input.requestId || !uuid.test(input.requestId) || !input.planDigest || !/^[a-f0-9]{64}$/.test(input.planDigest))
    throw new SpeechError(400, "storage_request_invalid", "Use the confirmed request UUID and model review.");
  const requestId = input.requestId.toLowerCase();
  const fingerprint = digest([binding, input.planDigest]);
  return service.withModelCleanup(async unload => {
    await authorize();
    const cache = service.downloads.directory, journal = join(dirname(cache), ".model-cleanup");
    if (!await directory(dirname(cache)) || !await directory(cache)) throw changed();
    if (!await directory(journal)) await mkdir(journal, { mode: 0o700 });
    const path = join(journal, requestId + ".json"), stage = join(cache, ".cleanup-" + requestId);
    let receipt = await readReceipt(path);
    if (receipt && receipt.fingerprint !== fingerprint) throw changed();
    if (!receipt) {
      const files = await service.downloads.verifiedWeights();
      if (![epoch, epoch - 1].some(slot => digest([binding, slot, files]) === input.planDigest)) throw changed();
      await makeRoom(journal);
      receipt = { fingerprint, files, staged: {} };
      await save(path, receipt);
    }
    if (!receipt.result) {
      let removedFiles = 0, removedBytes = 0;
      if (!await directory(stage)) await mkdir(stage, { mode: 0o700 });
      for (const file of receipt.files) {
        const pending = join(stage, file.id);
        let held = await weightStamp(pending, file.id);
        if (!held) {
          try { await lstat(pending); throw changed(); } catch (error) { if (!missing(error)) throw error; }
          const source = service.downloads.path(file.id);
          if (!sameWeight(await weightStamp(source, file.id), file)) continue;
          await unload(file.id);
          await authorize();
          if (!sameWeight(await weightStamp(source, file.id), file)) continue;
          await rename(source, pending);
          held = await weightStamp(pending, file.id);
          if (held?.identity !== file.identity) throw changed();
        } else if (receipt.staged[file.id]) {
          if (!sameWeight(held, receipt.staged[file.id]!)) throw changed();
        } else {
          // A crash between rename and its receipt leaves only the original object
          // identity. Revalidate the whole pinned artifact before adopting it.
          held = await service.downloads.verifyStaged(pending, file);
          if (!held) throw changed();
        }
        if (!receipt.staged[file.id]) {
          receipt.staged[file.id] = held;
          await syncDirectory(stage);
          await save(path, receipt);
        }
        service.downloads.forgetEvicted(file);
        removedFiles++; removedBytes += file.bytes;
      }
      await syncDirectory(stage);
      await syncDirectory(cache);
      receipt.result = { groupId: modelGroup, requestId, removedFiles, removedBytes, skippedFiles: receipt.files.length - removedFiles };
      await save(path, receipt);
    }
    // A restart may already have restored the public filename. Only unlink
    // reviewed inodes from this request's private staging directory.
    if (await directory(stage)) {
      for (const file of receipt.files) {
        const pending = join(stage, file.id);
        const staged = receipt.staged[file.id];
        if (staged && sameWeight(await weightStamp(pending, file.id), staged)) await unlink(pending);
      }
      await rmdir(stage);
      await syncDirectory(cache);
    }
    if (receipt.files.length) await save(path, { ...receipt, files: [], staged: {} });
    return receipt.result;
  });
}
