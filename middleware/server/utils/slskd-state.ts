/**
 * Clasificación de los estados de transferencia de slskd.
 *
 * slskd serializa `TransferStates` (un enum de flags de Soulseek.NET) como
 * texto separado por comas. `Completed` NO significa "descargado": sólo indica
 * que la transferencia llegó a un estado terminal. El resultado real es el flag
 * que lo acompaña:
 *
 *   Completed, Succeeded  → descarga correcta (el archivo está en disco)
 *   Completed, Rejected   → el peer remoto rechazó la petición
 *   Completed, TimedOut   → se agotó el tiempo de espera
 *   Completed, Errored    → error de transferencia
 *   Completed, Aborted    → transferencia abortada
 *   Completed, Cancelled  → cancelada localmente (o por nosotros)
 *
 * Tratar cualquier `Completed` como éxito marca como descargados archivos que
 * no existen. Usar siempre estos helpers.
 */

const FAILURE_FLAGS = ["Rejected", "Cancelled", "TimedOut", "Errored", "Aborted"] as const;

/** True cuando la transferencia terminó bien y el archivo está en disco. */
export function isSlskdSucceeded(state?: string | null): boolean {
  const s = String(state ?? "");
  // "Completed, Succeeded" es el formato actual; "Completed" a secas sólo se
  // da en versiones antiguas/malformadas.
  return s.includes("Succeeded") || s === "Completed";
}

/** Devuelve el flag de fallo (Rejected/Cancelled/…) o null si no es un fallo. */
export function slskdFailureFlag(state?: string | null): string | null {
  if (isSlskdSucceeded(state)) return null;
  const s = String(state ?? "");
  for (const flag of FAILURE_FLAGS) {
    if (s.includes(flag)) return flag;
  }
  return null;
}

/** True para cualquier estado terminal fallido. */
export function isSlskdFailed(state?: string | null): boolean {
  return slskdFailureFlag(state) !== null;
}

/**
 * Rechazo por límite de cola/ratio del peer ("Too many megabytes",
 * "Too many files"): no es un fallo definitivo, es una espera — el cliente
 * remoto pide que se reintente más tarde. Los mensajes con cuota diaria o
 * semanal ("Too many files this week", "Too many failures today") sí son
 * rechazos duros y no deben reintentarse.
 */
export function isSlskdPeerQueueLimit(exception?: string | null): boolean {
  const e = String(exception ?? "");
  if (!e) return false;
  if (/too many (files|megabytes) this (week|day)|too many failures today/i.test(e)) {
    return false;
  }
  return /too many (files|megabytes)/i.test(e);
}

/** Transferencia rechazada pero sólo por la cola/ratio del peer (en espera). */
export function isSlskdPeerLimited(
  state?: string | null,
  exception?: string | null,
): boolean {
  return slskdFailureFlag(state) === "Rejected" && isSlskdPeerQueueLimit(exception);
}

/**
 * Fallo que puede tener sentido reintentar más tarde. Se excluye Cancelled:
 * una cancelación es una acción explícita y no debe resucitarse sola.
 */
export function isSlskdRetryableFailure(state?: string | null): boolean {
  const flag = slskdFailureFlag(state);
  return flag !== null && flag !== "Cancelled";
}
