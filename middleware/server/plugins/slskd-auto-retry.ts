/**
 * Reintento automático (acotado) de descargas slskd fallidas.
 *
 * slskd NO reintenta las transferencias rechazadas/fallidas: `TransferStates`
 * es terminal y su Retry.Do excluye explícitamente TransferRejectedException.
 * Los archivos se quedan para siempre en `Completed, Rejected` (o TimedOut /
 * Errored / Aborted) aunque no existan en disco. Este plugin los vuelve a
 * encolar con un número máximo de intentos y backoff creciente.
 *
 * Dos clases de fallo, con políticas distintas:
 *  - Límite de cola/ratio del peer (`Transfer rejected: Too many megabytes` /
 *    `Too many files`): NO es un fallo definitivo, es una espera. Se reintenta
 *    con paciencia (~3 días: espera inicial 30 min y luego 1h, 2h, 4h y cada
 *    8h hasta 12 intentos) para cuando el peer libere su cola.
 *  - Otros fallos (File not shared, TimedOut, Errored, Aborted): 3 intentos con
 *    backoff 30 min → 2 h → 12 h.
 *
 * Reglas:
 *  - Nunca `Cancelled` (cancelación explícita): además borra su contador.
 *  - Contador persistido por archivo (username+filename) en `slskd_retry_attempts`.
 *  - Sólo fallos recientes (48 h) para no resucitar un backlog histórico.
 *  - Máximo MAX_PER_CYCLE reintentos por ciclo para no saturar slskd.
 *  - Un éxito posterior limpia el contador del archivo.
 *  - `SLSKD_AUTO_RETRY=false` desactiva el plugin.
 */
import { useDatabase } from "../utils/database";
import { useSlskdClient } from "../utils/slskd-client";
import {
  isSlskdSucceeded,
  isSlskdRetryableFailure,
  isSlskdPeerLimited,
  slskdFailureFlag,
} from "../utils/slskd-state";
import { retrySlskdTransfers } from "../utils/slskd-retry";

const GUARD_KEY = "__transmule_slskd_auto_retry_started__";
const INTERVAL_MS = 5 * 60_000;
const FIRST_RUN_MS = 45_000;
const MAX_PER_CYCLE = 25;
const RECENT_MS = 48 * 60 * 60_000;

// Fallos "normales".
const MAX_ATTEMPTS = 3;
const BACKOFF_MS = [30 * 60_000, 2 * 60 * 60_000, 12 * 60 * 60_000];

// Límite de cola/ratio del peer: esperar sin prisa (~3 días en total).
const PEER_MAX_ATTEMPTS = 12;
const PEER_INITIAL_DELAY_MS = 30 * 60_000;
const PEER_BACKOFF_MS = [
  60 * 60_000, // tras intento 1
  2 * 60 * 60_000,
  4 * 60 * 60_000,
  8 * 60 * 60_000,
  8 * 60 * 60_000,
  8 * 60 * 60_000,
  8 * 60 * 60_000,
  8 * 60 * 60_000,
  8 * 60 * 60_000,
  8 * 60 * 60_000,
  8 * 60 * 60_000,
];

let running = false;

interface Candidate {
  username: string;
  id?: string | number | null;
  filename: string;
  size: number;
  state: string;
  exception: string | null;
  peerLimited: boolean;
  key: string;
  attempts: number;
}

async function processFailedDownloads(): Promise<void> {
  if (process.env.SLSKD_AUTO_RETRY === "false") return;
  if (running) return;
  running = true;
  try {
    const db = useDatabase();
    const client = useSlskdClient();
    const grouped = await client.getTransfersGrouped("download");
    const now = Date.now();
    const nowIso = new Date(now).toISOString();

    const getRow = db.prepare("SELECT attempts, next_attempt_at FROM slskd_retry_attempts WHERE key = ?");
    const delRow = db.prepare("DELETE FROM slskd_retry_attempts WHERE key = ?");
    const upsert = db.prepare(`
      INSERT INTO slskd_retry_attempts
        (key, username, filename, size, attempts, last_state, last_exception, last_attempt_at, next_attempt_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        size = excluded.size,
        attempts = excluded.attempts,
        last_state = excluded.last_state,
        last_exception = excluded.last_exception,
        last_attempt_at = excluded.last_attempt_at,
        next_attempt_at = excluded.next_attempt_at
    `);

    const candidates: Candidate[] = [];

    for (const userGrp of grouped ?? []) {
      const groupUser = userGrp.username ?? "";
      for (const dir of userGrp.directories ?? []) {
        for (const file of dir.files ?? []) {
          const username = file.username || groupUser;
          const filename = file.filename;
          if (!username || !filename) continue;
          const key = `${username}\n${filename}`;

          if (isSlskdSucceeded(file.state)) {
            delRow.run(key);
            continue;
          }
          const flag = slskdFailureFlag(file.state);
          if (!flag) continue; // activo / en cola
          if (!isSlskdRetryableFailure(file.state)) {
            // Cancelled → acción manual: cancela también el auto-proceso.
            delRow.run(key);
            continue;
          }

          const endedMs = file.endedAt ? Date.parse(file.endedAt) : NaN;
          if (Number.isFinite(endedMs) && now - endedMs > RECENT_MS) continue;

          const exception = file.exception ? String(file.exception) : null;
          const peerLimited = isSlskdPeerLimited(file.state, exception);

          const row = getRow.get(key) as { attempts?: number; next_attempt_at?: string | null } | undefined;
          if (!row && peerLimited) {
            // Primera vez que vemos un rechazo por cola/ratio: esperar a que
            // el peer drene su cola antes de molestarle de nuevo.
            upsert.run(
              key,
              username,
              filename,
              Number(file.size ?? 0),
              0,
              String(file.state ?? flag),
              exception,
              null,
              new Date(now + PEER_INITIAL_DELAY_MS).toISOString(),
            );
            console.log(
              `[slskd-retry] peer queue limit, waiting 30m before first retry: ${username} — ${filename} (${exception ?? ""})`,
            );
            continue;
          }

          const attempts = Number(row?.attempts ?? 0);
          const maxAttempts = peerLimited ? PEER_MAX_ATTEMPTS : MAX_ATTEMPTS;
          if (attempts >= maxAttempts) continue;
          if (row?.next_attempt_at) {
            const nextMs = Date.parse(row.next_attempt_at);
            if (Number.isFinite(nextMs) && nextMs > now) continue;
          }

          candidates.push({
            username,
            id: file.id,
            filename,
            size: Number(file.size ?? 0),
            state: String(file.state ?? flag),
            exception,
            peerLimited,
            key,
            attempts,
          });
        }
      }
    }

    if (candidates.length === 0) return;
    for (const c of candidates.slice(0, MAX_PER_CYCLE)) {
      const result = await retrySlskdTransfers(client, [
        { username: c.username, id: c.id, filename: c.filename, size: c.size },
      ]);
      const ok = result.enqueued > 0 && result.failed === 0;
      const attemptNo = c.attempts + 1;
      const maxAttempts = c.peerLimited ? PEER_MAX_ATTEMPTS : MAX_ATTEMPTS;
      const backoff = c.peerLimited ? PEER_BACKOFF_MS : BACKOFF_MS;
      const delayMs = backoff[Math.min(attemptNo - 1, backoff.length - 1)];
      const nextIso = ok
        ? attemptNo < maxAttempts
          ? new Date(now + delayMs).toISOString()
          : null
        : new Date(now + 15 * 60_000).toISOString();

      upsert.run(
        c.key,
        c.username,
        c.filename,
        c.size,
        attemptNo,
        c.state,
        c.exception,
        nowIso,
        nextIso,
      );

      const kind = c.peerLimited ? "peer queue" : "failure";
      console.log(
        `[slskd-retry] ${kind} ${ok ? "re-queued" : "retry failed"} #${attemptNo}/${maxAttempts}: ${c.username} — ${c.filename} (${c.exception ?? c.state})${result.removed ? "" : " [record not removed]"}`,
      );
    }
  } catch (err: any) {
    console.warn(`[slskd-retry] cycle error: ${err?.message ?? err}`);
  } finally {
    running = false;
  }
}

export default defineNitroPlugin(() => {
  if ((globalThis as any)[GUARD_KEY]) return;
  (globalThis as any)[GUARD_KEY] = true;

  setTimeout(() => void processFailedDownloads(), FIRST_RUN_MS);
  setInterval(() => void processFailedDownloads(), INTERVAL_MS);
});
