import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { DEFAULT_MODEL, MODELS } from "../src/catalog.js";
import { Downloads } from "../src/downloads.js";
import type { NativeEngine } from "../src/engine.js";
import { cleanModels } from "../src/model-cleanup.js";
import { SpeechService } from "../src/service.js";

const [data, cache, inputJson, text] = process.argv.slice(2);
const model = { ...MODELS.find(entry => entry.id === DEFAULT_MODEL)!, bytes: Buffer.byteLength(text!), sha256: createHash("sha256").update(text!).digest("hex") };
const downloads = new Downloads(join(cache!, "models"), [model], async () => { throw new Error("Unexpected download in the cleanup child."); });
const engine = Object.assign(new EventEmitter(), {
  status: () => ({ phase: "idle", modelId: null, busy: false }), devices: async () => [], load: async () => {}, close: async () => {},
});
const service = new SpeechService(data!, cache!, engine as unknown as NativeEngine, downloads);
await service.initialize();
if (!downloads.isInstalled(model.id)) throw new Error("The crash fixture requires a verified weight.");
const actor = { userId: "admin", principalId: "shell", hostRole: "host.admin", resourceIds: ["speech-models", "recoverable"] };
service.on("change", () => {
  // The source has entered this request's private stage, before aggregate completion.
  if (!downloads.isInstalled(model.id)) process.kill(process.pid, "SIGKILL");
});
await cleanModels(service, "apply", JSON.parse(inputJson!), actor, async () => actor);
throw new Error("The cleanup unexpectedly survived the intended interruption.");
