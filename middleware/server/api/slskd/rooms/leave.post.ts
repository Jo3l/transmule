import {
  PRESENCE_ROOM,
  isPresenceEnabled,
} from "../../../utils/slskd-presence";

defineRouteMeta({
  openAPI: {
    tags: ["slskd"],
    summary: "Leave a chat room",
    description:
      "Leaves a joined Soulseek chat room and drops it from slskd's durable auto-join list (except the TransMule presence channel, which is owned by its own setting). The local message archive is kept.",
    responses: {
      200: { description: "Left" },
      502: { description: "slskd connection error" },
    },
  },
});

export default defineEventHandler(async (event) => {
  requireUser(event);

  const client = useSlskdClient();
  const body = await readBody(event);
  const roomName = typeof body === "string" ? body : body?.roomName;

  if (!roomName) {
    throw createError({ statusCode: 400, statusMessage: "roomName is required" });
  }

  try {
    const ok = await client.leaveRoom(roomName);

    // Salir por la UI también debe quitarlo de la lista durable, o el canal
    // vuelve a unirse solo tras el siguiente reinicio. La excepción es el canal
    // de presencia: lo gestiona su propio ajuste (Ajustes → Presencia), no la
    // pestaña de chat.
    const isPresenceRoom =
      roomName.toLowerCase() === PRESENCE_ROOM.toLowerCase();
    if (ok && !(isPresenceRoom && isPresenceEnabled())) {
      try {
        await client.updateConfig({ removeRoom: roomName });
      } catch (err: any) {
        console.warn(
          `[slskd] leave: no se pudo quitar "${roomName}" de rooms:`,
          err?.message,
        );
      }
    }

    return { success: ok };
  } catch (err: any) {
    throw createError({
      statusCode: 502,
      statusMessage: `slskd leave room error: ${err.message}`,
    });
  }
});
