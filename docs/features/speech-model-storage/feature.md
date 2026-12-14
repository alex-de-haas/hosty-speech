---
created: 2026-11-26
updated: 2026-12-14
summary: Speech preserves model installation choices in backups and restores missing verified weights into its cache.
---

# Speech model storage

Hosty Storage identifies `data` as **Speech settings and model selection** and
`cache/models` as **Downloaded speech models**. App backups include recognition settings and
the list of requested installations. Model weights and partial downloads remain in cache.

Speech saves the selected model, backend and recording limit in `data/settings.json`.
`data/model-installations.json` stores the requested model IDs and any pending uninstall.
An administrator's download request is durable before the transfer starts. At startup Speech
verifies existing weights by catalog length and SHA-256. It uses valid local weights offline
and downloads missing requested models from their pinned sources. It verifies the staging file
before renaming it into place. The selected model loads as soon as its weights are ready. Each
failed transfer has two automatic retries, after 15 seconds and one minute. Settings shows
download progress, verification, errors and the next retry time. An administrator can retry
or cancel recovery. Restarting the service starts a new recovery attempt for wanted models.

The HTTP listener serves health checks during startup. Recognition becomes ready after the
selected model passes verification and loads. Other weights are then checked individually.
Settings changes and storage maintenance wait for that scan to finish. Pending removals
are completed before activation. Startup failure closes the listener and native worker.
SIGTERM or SIGINT during verification cancels the scan and waits for shutdown without
reporting a startup failure. A worker shutdown failure still causes a nonzero exit.

An upgrade imports verified installed weights. When earlier settings name a model whose file
is missing, Settings offers **Restore model** or **Keep uninstalled**. A fresh installation
waits for an administrator's download request. **Delete** unloads the active model before
removing its weights, clears installation intent and journals the removal so a restart
finishes an interrupted uninstall. Removing only recoverable cache leaves installation
intent intact. Recognition with a missing selected model requires access to its pinned
source before it can resume.

## Cleaning downloaded weights

In Hosty Storage an administrator can include nonessential data and select **Downloaded
speech models** for Speech or as part of host cleanup. The preview counts one file per
verified installed model and the combined file sizes. The normal cache-only review excludes
these weights. During recognition, activation, a download, verification, uninstall or an
ongoing cleanup the owner reports that it is busy. Another review can proceed after the
operation finishes.

Confirmation reserves model access and waits for the resident worker to exit before
moving the selected weights. Recognition becomes unavailable until the selected weights
are restored. Settings and wanted model IDs stay in app data. An explicit download in
Speech Settings or the next startup restores the missing wanted weights from the catalog.
The normal Settings **Delete** action cancels that installation choice.

Only the reviewed file revisions qualify. Links, partial downloads and manually placed
files stay in place. A private cache receipt in `cache/.model-cleanup` records each
confirmed operation. On interruption the same request finishes from its own staging
directory. Replaying an operation after startup restores its original result and
preserves any freshly downloaded replacement. Completed receipts expire after seven
days during subsequent cleanup operations and the journal holds at most 1,024 requests.

An isolated Hosty child Core exercised both host and per-app previews, evicted two tiny
catalog fixtures including the resident selection, and restored both on restart.
The post-cleanup backup contained only `settings.json` and `model-installations.json`
in app data. A repeat of the confirmed request preserved the restored files.

## Testing Expectations

- Hold verification open, check health, gate writes, and exercise recognition while a
  different model is pending. Check port conflicts and failed initialization cleanup.
  Both termination signals should stop verification cleanly. An unexpected verification
  abort should still fail startup.
- Test first use, upgrade with present and missing legacy weights, explicit recovery choices,
  restart with offline verified weights, cache loss and automatic activation.
- Cover download integrity, unavailable sources, bounded retries, cancellation and shutdown
  during transfer. Reopen an incomplete uninstall and confirm the deleted selection stays absent.
- Exercise guarded preview/apply, active recognition and download, confirmed native exit,
  a replaced or linked source, a staging collision and process death after staging.
  Verify exact replay across restart and the contents of the app-data backup.
- Test on an isolated native runtime with a pinned model and synthetic speech. Record the OS,
  architecture, model, quantization and actual device alongside the result.
