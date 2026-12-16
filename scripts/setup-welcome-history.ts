import { defineCustomInstallationStep } from "@adobe/aio-commerce-lib-app/management";
import { ensureHistoryIndexes, openDatabase } from "../src/shared/welcome-store.ts";

export default defineCustomInstallationStep(async (_config, context) => {
  const db = await openDatabase(context.params as Record<string, unknown>);
  try {
    const result = await ensureHistoryIndexes(db.history);
    context.logger.info(`welcome_delivery_history indexes: ${result.created} created, ${result.existing} existing`);
    return { status: "success", ...result };
  } finally {
    await db.close();
  }
});
