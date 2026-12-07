/**
 * Archiva los mensajes de los canales de Soulseek.
 *
 * Por qué existe: slskd no persiste el chat de canales. `RoomTracker` guarda
 * los últimos 25 mensajes por canal sólo en memoria, y el propio código de slskd
 * lo marca como pendiente ("todo: persist these in the database"). Sin este
 * sondeo, cualquier mensaje que llegue mientras nadie tiene el chat abierto se
 * pierde, y todo el historial se va con el contenedor.
 *
 * El plugin de cliente también archiva al leer (lo que garantiza historial desde
 * el primer render); esto sólo cubre el hueco de los mensajes recibidos sin
 * ninguna pestaña abierta.
 */
import { useSlskdClient } from "../utils/slskd-client";
import { archiveChatMessages } from "../utils/slskd-chat-archive";

const INTERVAL_MS = 10_000;
const FIRST_RUN_MS = 15_000;
const GUARD_KEY = "__transmule_slskd_chat_archiver_started__";

let running = false;

async function archiveJoinedRooms(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const client = useSlskdClient();
    const rooms = await client.getJoinedRooms();
    for (const name of rooms) {
      try {
        const messages = await client.getRoomMessages(name);
        if (messages.length) archiveChatMessages("room", name, messages);
      } catch {
        /* canal cerrado entre las dos llamadas — nada que archivar */
      }
    }
  } catch {
    /* slskd no disponible (arrancando/reiniciando): se reintenta al siguiente ciclo */
  } finally {
    running = false;
  }
}

export default defineNitroPlugin(() => {
  if ((globalThis as any)[GUARD_KEY]) return;
  (globalThis as any)[GUARD_KEY] = true;

  setTimeout(() => void archiveJoinedRooms(), FIRST_RUN_MS);
  setInterval(() => void archiveJoinedRooms(), INTERVAL_MS);
});
