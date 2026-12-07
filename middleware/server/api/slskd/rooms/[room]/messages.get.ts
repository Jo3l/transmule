import {
  archiveChatMessages,
  getArchivedChatMessages,
  mergeChatMessages,
} from "../../../../utils/slskd-chat-archive";

defineRouteMeta({
  openAPI: {
    tags: ["slskd"],
    summary: "Get room messages",
    description:
      "Returns messages for a joined Soulseek chat room, merged with TransMule's local archive. slskd only keeps the last 25 messages per room in memory, so the archive is what survives restarts and shows the same history on every device.",
    responses: {
      200: { description: "Messages list" },
      502: { description: "slskd connection error" },
    },
  },
});

export default defineEventHandler(async (event) => {
  requireUser(event);

  const client = useSlskdClient();
  const roomName = decodeURIComponent(getRouterParam(event, "room") ?? "");

  if (!roomName) {
    throw createError({ statusCode: 400, statusMessage: "room is required" });
  }

  // slskd puede no responder (reiniciando) o no tener ya el canal unido; en
  // ambos casos el archivo local conserva el historial.
  let live: any[] = [];
  let liveError: any = null;
  try {
    live = await client.getRoomMessages(roomName);
  } catch (err: any) {
    liveError = err;
  }

  if (live.length) archiveChatMessages("room", roomName, live);
  const archived = getArchivedChatMessages("room", roomName);

  if (live.length === 0 && archived.length === 0 && liveError) {
    throw createError({
      statusCode: 502,
      statusMessage: `slskd room messages error: ${liveError.message}`,
    });
  }

  return mergeChatMessages(roomName, live, archived);
});
