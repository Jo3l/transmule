defineRouteMeta({
  openAPI: {
    tags: ["slskd"],
    summary: "Join a chat room",
    description:
      "Joins a Soulseek chat room and records it in slskd's durable `rooms` list, so the channel is auto-joined again after a restart or a reconnect.",
    responses: {
      200: { description: "Joined" },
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
    const ok = await client.joinRoom(roomName);

    // `rooms` es la lista de auto-unión de slskd. El conjunto de canales unidos
    // en caliente vive sólo en memoria (RoomTracker) y `GET /rooms/joined` sale
    // de ahí: sin esto, reiniciar el contenedor se lleva el canal y su historial.
    if (ok) {
      try {
        await client.updateConfig({ ensureRoom: roomName });
      } catch (err: any) {
        console.warn(
          `[slskd] join: no se pudo persistir "${roomName}" en rooms:`,
          err?.message,
        );
      }
    }

    return { success: ok };
  } catch (err: any) {
    throw createError({
      statusCode: 502,
      statusMessage: `slskd join room error: ${err.message}`,
    });
  }
});
