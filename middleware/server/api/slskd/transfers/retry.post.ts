import { retrySlskdTransfers } from "../../../utils/slskd-retry";
import { isSlskdRetryableFailure, slskdFailureFlag } from "../../../utils/slskd-state";

defineRouteMeta({
  openAPI: {
    tags: ["slskd"],
    summary: "Retry failed Soulseek downloads",
    description:
      "Removes failed transfer records in the given user/directory groups and re-enqueues only the failed files (not the succeeded ones).",
    responses: {
      200: { description: "Retry summary" },
      502: { description: "slskd connection error" },
    },
  },
});

interface RetryGroup {
  username: string;
  directory?: string;
}

function normSlskdPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "");
}

export default defineEventHandler(async (event) => {
  requireUser(event);

  const client = useSlskdClient();
  const body = await readBody(event);
  const groups: RetryGroup[] = Array.isArray(body?.groups) ? body.groups : [];

  if (groups.length === 0) {
    throw createError({ statusCode: 400, statusMessage: "groups are required" });
  }

  try {
    const grouped = await client.getTransfersGrouped("download");
    const targets: Parameters<typeof retrySlskdTransfers>[1] = [];

    for (const group of groups) {
      const userGrp = grouped.find((g: any) => g.username === group.username);
      if (!userGrp) continue;
      const parent = group.directory ? normSlskdPath(group.directory) : "";

      for (const dir of userGrp.directories ?? []) {
        const dirPath = normSlskdPath(dir.directory ?? "");
        const inScope = parent ? dirPath === parent || dirPath.startsWith(parent + "/") : true;
        if (!inScope) continue;
        for (const file of dir.files ?? []) {
          // Sólo fallos: un grupo grande puede tener archivos ya descargados y
          // no queremos volver a encolarlos (ni pisar el archivo en disco).
          if (!isSlskdRetryableFailure(file.state) && slskdFailureFlag(file.state) !== "Cancelled") {
            continue;
          }
          targets.push({
            username: group.username,
            id: file.id,
            filename: file.filename,
            size: file.size ?? 0,
          });
        }
      }
    }

    const result = await retrySlskdTransfers(client, targets);
    console.log(
      `[slskd] manual retry: groups=${groups.length} targets=${targets.length} removed=${result.removed} enqueued=${result.enqueued} failed=${result.failed}`,
    );
    return { success: result.failed === 0, ...result };
  } catch (err: any) {
    throw createError({
      statusCode: 502,
      statusMessage: `slskd retry error: ${err.message}`,
    });
  }
});
