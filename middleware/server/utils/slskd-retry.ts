/**
 * Reintento de transferencias slskd fallidas.
 *
 * Para volver a pedir un archivo a un peer hay que borrar primero el registro
 * terminal que slskd conserva (si no, slskd responde "Skipped: Already in
 * progress" o lo ignora) y después volver a encolarlo con el mismo
 * username/filename/size. Se comparte entre el reintento manual de la UI y el
 * plugin de reintento automático.
 */

import type { SlskdClient } from "./slskd-client";

export interface SlskdRetryTarget {
  username: string;
  id?: string | number | null;
  filename: string;
  size: number;
}

export interface SlskdRetryResult {
  removed: number;
  enqueued: number;
  failed: number;
}

const DELETE_CONCURRENCY = 10;

/** Borra el registro de la transferencia (sin tocar el archivo en disco). */
export async function removeSlskdTransferRecords(
  client: SlskdClient,
  targets: SlskdRetryTarget[],
): Promise<number> {
  const ids = targets.filter((t) => t.id != null && !String(t.id).startsWith("synth-"));
  let removed = 0;
  for (let i = 0; i < ids.length; i += DELETE_CONCURRENCY) {
    const batch = ids.slice(i, i + DELETE_CONCURRENCY);
    const settled = await Promise.allSettled(
      batch.map((t) => client.cancelTransfer(t.username, String(t.id), "download", true)),
    );
    removed += settled.filter((r) => r.status === "fulfilled" && r.value).length;
  }
  return removed;
}

/**
 * Quita los registros fallidos y re-encola los archivos agrupados por peer.
 * Un lote por peer usa la API batch cuando slskd la soporta (fallback interno).
 */
export async function retrySlskdTransfers(
  client: SlskdClient,
  targets: SlskdRetryTarget[],
): Promise<SlskdRetryResult> {
  if (targets.length === 0) return { removed: 0, enqueued: 0, failed: 0 };

  const removed = await removeSlskdTransferRecords(client, targets);

  const byUser = new Map<string, { filename: string; size: number }[]>();
  for (const t of targets) {
    if (!byUser.has(t.username)) byUser.set(t.username, []);
    byUser.get(t.username)!.push({ filename: t.filename, size: t.size || 0 });
  }

  let enqueued = 0;
  let failed = 0;
  for (const [username, files] of byUser) {
    if (files.length === 1) {
      const res = await client.startDownload(username, files);
      if (res.success) enqueued += 1;
      else failed += 1;
      continue;
    }
    const res = await client.enqueueDownloadBatch(username, files, {
      batchId: crypto.randomUUID(),
    });
    if (res.success) {
      // 207 = parte encolada y parte rechazada por duplicado/error.
      const failures = Array.isArray(res.body?.failures) ? res.body.failures.length : 0;
      enqueued += Math.max(0, files.length - failures);
      failed += failures;
    } else {
      failed += files.length;
    }
  }

  return { removed, enqueued, failed };
}
