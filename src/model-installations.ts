import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MODELS, modelById } from "./catalog.js";
import type { Downloads } from "./downloads.js";
import { SpeechError } from "./errors.js";

type Intent = { version: 1; wanted: string[]; removing: string[]; legacyMissing: string | null };
const empty: Intent = { version: 1, wanted: [], removing: [], legacyMissing: null };

function validIds(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 256 && value.every(id => typeof id === "string" && /^[a-z0-9.-]{1,100}$/.test(id))
    && new Set(value).size === value.length;
}

export class ModelInstallations {
  private intent: Intent = empty;
  private readonly file: string;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly transfers = new Map<string, Promise<void>>();
  private readonly retryAt = new Map<string, string>();
  private commands: Promise<void> = Promise.resolve();
  private closed = false;
  private pendingCommands = 0;
  private cleanupActive = false;

  get busy() { return this.pendingCommands > 0 || this.transfers.size > 0 || this.cleanupActive; }

  async withCleanup<T>(work: () => Promise<T>): Promise<T> {
    if (this.closed || this.busy) throw new SpeechError(409, "storage_busy", "A model installation is active. Review storage again.");
    this.cleanupActive = true;
    try { return await work(); }
    finally { this.cleanupActive = false; }
  }

  constructor(dataDirectory: string, private readonly downloads: Downloads, private readonly onRecovered: (id: string) => Promise<void>,
    private readonly changed: () => void, private readonly retryDelays: readonly number[] = [15_000, 60_000]) {
    this.file = join(dataDirectory, "model-installations.json");
  }

  state() {
    return { wanted: [...this.intent.wanted], legacyMissing: this.intent.legacyMissing, retryAt: Object.fromEntries(this.retryAt) };
  }

  async readIntent(): Promise<boolean> {
    try {
      const value = JSON.parse(await readFile(this.file, "utf8"));
      if (value?.version !== 1 || !validIds(value.wanted) || !validIds(value.removing)
        || value.wanted.some((id: string) => value.removing.includes(id))
        || !(value.legacyMissing === null || validIds([value.legacyMissing]))) throw new Error("Invalid model installation settings");
      this.intent = value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        throw new SpeechError(503, "model_intent_invalid", "Model installation settings could not be read. Restore the app settings backup.");
      return false;
    }
    // A crash after saving the uninstall but before unlinking must never reactivate that file.
    for (const id of this.intent.removing.filter(id => modelById(id))) {
      await this.downloads.remove(id);
      await this.save({ ...this.intent, removing: this.intent.removing.filter(entry => entry !== id) });
    }
    return true;
  }

  async importLegacy(legacySelection: string | null) {
    const wanted = MODELS.filter(model => this.downloads.isInstalled(model.id)).map(model => model.id);
    const legacyMissing = legacySelection && !wanted.includes(legacySelection) ? legacySelection : null;
    await this.save({ ...empty, wanted, legacyMissing });
  }

  recoverMissing(selected: string) {
    for (const id of new Set([selected, ...this.intent.wanted]))
      if (this.intent.wanted.includes(id) && modelById(id) && !this.downloads.isInstalled(id)) this.begin(id);
  }

  private async save(next: Intent) {
    const temp = this.file + ".tmp";
    try {
      await writeFile(temp, JSON.stringify(next) + "\n", { mode: 0o600 });
      await rename(temp, this.file);
      this.intent = next;
    } finally { await unlink(temp).catch(() => {}); }
  }

  private command(id: string, action: () => Promise<void>) {
    if (this.cleanupActive) throw new SpeechError(409, "storage_busy", "Speech is cleaning model storage. Retry shortly.");
    this.pendingCommands++;
    const job = this.commands.then(async () => {
      if (this.closed) throw new SpeechError(503, "speech_stopping", "Speech is stopping.");
      if (!modelById(id)) throw new SpeechError(404, "model_unknown", "Choose a model from the catalog.");
      await action();
      this.changed();
    }).finally(() => { this.pendingCommands--; });
    this.commands = job.catch(() => {});
    return job;
  }

  download(id: string) {
    return this.command(id, async () => {
      if (this.intent.removing.includes(id)) throw new SpeechError(409, "model_busy", "Complete the previous removal before downloading again.");
      if (!this.intent.wanted.includes(id) || this.intent.legacyMissing === id) {
        await this.save({ ...this.intent, wanted: [...new Set([...this.intent.wanted, id])],
          legacyMissing: this.intent.legacyMissing === id ? null : this.intent.legacyMissing });
      }
      this.clearRetry(id);
      this.begin(id);
    });
  }

  cancel(id: string) {
    return this.command(id, async () => {
      if (this.downloads.isInstalled(id)) return;
      this.clearRetry(id);
      await this.save({ ...this.intent, wanted: this.intent.wanted.filter(entry => entry !== id),
        legacyMissing: this.intent.legacyMissing === id ? null : this.intent.legacyMissing });
      this.clearRetry(id);
      await this.downloads.cancel(id);
    });
  }

  uninstall(id: string, unload: () => Promise<void>) {
    return this.command(id, async () => {
      const state = this.downloads.state()[id]?.state;
      if (state === "downloading" || state === "verifying")
        throw new SpeechError(409, "model_busy", "Wait for the model download or verification to finish.");
      this.clearRetry(id);
      await unload();
      await this.save({ ...this.intent, wanted: this.intent.wanted.filter(entry => entry !== id),
        removing: [...new Set([...this.intent.removing, id])], legacyMissing: this.intent.legacyMissing === id ? null : this.intent.legacyMissing });
      this.clearRetry(id);
      await this.downloads.remove(id);
      await this.save({ ...this.intent, removing: this.intent.removing.filter(entry => entry !== id) });
    });
  }

  private clearRetry(id: string) {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    this.retryAt.delete(id);
  }

  private begin(id: string, attempt = 0) {
    if (this.closed || this.transfers.has(id) || this.downloads.isInstalled(id) || !this.intent.wanted.includes(id)) return;
    if (this.cleanupActive) {
      this.timers.set(id, setTimeout(() => { this.clearRetry(id); this.begin(id, attempt); }, 1000).unref());
      return;
    }
    this.downloads.start(id);
    const job = this.downloads.wait(id).then(async () => {
      if (this.closed || !this.intent.wanted.includes(id)) return;
      if (this.downloads.isInstalled(id)) {
        await this.onRecovered(id);
        return;
      }
      const delay = this.retryDelays[attempt];
      if (this.downloads.state()[id]?.state !== "failed" || delay === undefined) return;
      this.retryAt.set(id, new Date(Date.now() + delay).toISOString());
      this.timers.set(id, setTimeout(() => {
        this.clearRetry(id);
        this.begin(id, attempt + 1);
      }, delay).unref());
    }).finally(() => { this.transfers.delete(id); this.changed(); });
    this.transfers.set(id, job);
  }

  async close() {
    this.closed = true;
    for (const id of [...this.timers.keys()]) this.clearRetry(id);
    await this.commands;
    await this.downloads.close();
    await Promise.all(this.transfers.values());
  }
}
