/**
 * Archivo local de mensajes de los canales de Soulseek.
 *
 * slskd NO persiste los mensajes de canales: `RoomService` los guarda sólo en
 * memoria (`RoomTracker`, con un tope de 25 por canal) y su propio código lo
 * deja anotado como pendiente — "todo: persist these in the database". Además
 * `GET /rooms/joined` sale de ese mismo tracker, así que un reinicio del
 * contenedor se lleva los canales unidos y el historial.
 *
 * TransMule archivalos aquí (SQLite) para que el historial sobreviva a
 * reinicios y sea idéntico desde cualquier dispositivo. La tabla es genérica
 * (`scope`) por si más adelante se archivan también las conversaciones
 * privadas, que hoy sí persiste slskd en su propia base de datos.
 */
import { createHash } from "node:crypto";
import { useDatabase } from "./database";

export type ChatScope = "room";

/** Mensaje tal y como lo sirve slskd (`RoomMessageResponse`). */
export interface ChatMessage {
  timestamp: string;
  username?: string;
  message: string;
  roomName?: string;
  self?: boolean | null;
}

/**
 * Tope de mensajes devueltos al frontend (los más recientes). El cliente
 * refresca cada 3 s, así que esto acota el payload; el archivo en SQLite guarda
 * todo.
 */
const MAX_RETURNED = 200;

/**
 * Clave de deduplicación. No se usa el timestamp como único porque slskd no
 * envía id en los mensajes de canal; el resto de campos identifica el mensaje.
 */
function messageHash(scope: ChatScope, name: string, m: any): string {
  const parts = [
    scope,
    name,
    String(m?.timestamp ?? ""),
    String(m?.username ?? m?.user ?? ""),
    String(m?.message ?? ""),
  ];
  return createHash("sha256").update(parts.join("\u0000")).digest("hex");
}

function toRow(m: any): ChatMessage {
  const self = m?.self === true ? true : m?.self === false ? false : null;
  return {
    timestamp: String(m?.timestamp ?? ""),
    username: String(m?.username ?? m?.user ?? ""),
    message: String(m?.message ?? ""),
    roomName: m?.roomName ? String(m.roomName) : undefined,
    self,
  };
}

/**
 * Guarda los mensajes nuevos de un canal. Idempotente: el UNIQUE del hash hace
 * que repetir el mismo lote (el cliente y el archivador sondean en paralelo) no
 * duplique nada.
 */
export function archiveChatMessages(
  scope: ChatScope,
  name: string,
  messages: any[],
): number {
  if (!Array.isArray(messages) || messages.length === 0) return 0;

  const db = useDatabase();
  const insert = db.prepare(
    `INSERT OR IGNORE INTO slskd_chat_messages
       (scope, name, timestamp, username, message, self, hash)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );

  let inserted = 0;
  for (const raw of messages) {
    const m = toRow(raw);
    if (!m.timestamp || !m.message) continue;
    const result = insert.run(
      scope,
      name,
      m.timestamp,
      m.username || null,
      m.message,
      m.self === null ? null : m.self ? 1 : 0,
      messageHash(scope, name, m),
    );
    if (Number(result.changes) > 0) inserted++;
  }
  return inserted;
}

/** Mensajes archivados de un canal, los `limit` más recientes en orden ascendente. */
export function getArchivedChatMessages(
  scope: ChatScope,
  name: string,
  limit = MAX_RETURNED,
): ChatMessage[] {
  const db = useDatabase();
  const rows = db
    .prepare(
      `SELECT timestamp, username, message, self
         FROM slskd_chat_messages
        WHERE scope = ? AND name = ?
        ORDER BY timestamp DESC, id DESC
        LIMIT ?`,
    )
    .all(scope, name, limit) as any[];

  return rows.reverse().map((r) => ({
    timestamp: String(r.timestamp ?? ""),
    username: String(r.username ?? ""),
    message: String(r.message ?? ""),
    roomName: name,
    self: r.self === null || r.self === undefined ? null : r.self === 1,
  }));
}

/**
 * Une el historial archivado con lo que slskd tiene en memoria, sin duplicar y
 * ordenado por timestamp (mismo formato ISO en ambos lados, así que el orden
 * lexicográfico es cronológico).
 */
export function mergeChatMessages(
  roomName: string,
  live: any[],
  archived: ChatMessage[],
): ChatMessage[] {
  const seen = new Set<string>();
  const merged: ChatMessage[] = [];

  const push = (m: ChatMessage) => {
    const key = messageHash("room", roomName, m);
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(m);
  };

  for (const m of archived) push(m);
  for (const m of live ?? []) push(toRow(m));

  merged.sort((a, b) =>
    a.timestamp === b.timestamp
      ? 0
      : a.timestamp < b.timestamp
        ? -1
        : 1,
  );

  return merged.slice(-MAX_RETURNED);
}

/** Borra el archivo de un canal (no se usa todavía; lo deja el esquema listo). */
export function clearArchivedChatMessages(scope: ChatScope, name: string): void {
  useDatabase()
    .prepare("DELETE FROM slskd_chat_messages WHERE scope = ? AND name = ?")
    .run(scope, name);
}
