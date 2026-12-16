import { getAdminUiPermissionClient } from "@adobe/aio-commerce-sdk/admin-ui/api";
import { getMassActionAclResourceId } from "@adobe/aio-commerce-sdk/admin-ui/mass-actions";
import { AdobeCommerceHttpClient, resolveCommerceHttpClientParams } from "@adobe/aio-commerce-sdk/api";
import {
  customerKey as deriveCustomerKey,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  openDatabase,
  parseCustomerId,
  type HistoryCollection,
  type HistoryDocument,
} from "../../../shared/welcome-store.ts";

const APP_ID = "customer-welcome-notifier";
const MASS_ACTION_ID = "welcome_history_view";
export const ACL_RESOURCE = getMassActionAclResourceId(APP_ID, "customer", MASS_ACTION_ID);

type Params = Record<string, unknown> & { __ow_headers?: Record<string, unknown> };
type Reply = { statusCode: number; headers?: Record<string, string>; body: Record<string, unknown> };
type Cursor = { t: string; id: string };
type Dependencies = {
  isAllowed: (params: Params) => Promise<boolean>;
  history: (params: Params) => Promise<{ history: HistoryCollection; close: () => Promise<void> }>;
  log: (entry: Record<string, unknown>) => void;
};

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const HEX64 = /^[a-f0-9]{64}$/;
const json = { "content-type": "application/json" };
const reply = (statusCode: number, body: Record<string, unknown>): Reply => ({ statusCode, headers: json, body });

export function parseLimit(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return DEFAULT_PAGE_SIZE;
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d{1,3}$/.test(value) ? Number(value) : NaN;
  return Number.isInteger(n) && n >= 1 && n <= MAX_PAGE_SIZE ? n : null;
}

export function encodeCursor(doc: Pick<HistoryDocument, "event_time" | "_id">): string {
  return Buffer.from(JSON.stringify({ t: doc.event_time, id: doc._id })).toString("base64url");
}

/** Decodes an opaque cursor into validated scalars only; anything else is rejected. */
export function decodeCursor(value: unknown): Cursor | null | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > 256 || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    const { t, id } = parsed as Record<string, unknown>;
    if (typeof t !== "string" || !ISO.test(t) || typeof id !== "string" || !HEX64.test(id)) return null;
    return { t, id };
  } catch {
    return null;
  }
}

/** Filter built exclusively from validated scalar values — no caller object reaches the database. */
export function buildFilter(customerKey: string, cursor?: Cursor) {
  if (!cursor) return { customer_key: customerKey };
  return {
    customer_key: customerKey,
    $or: [{ event_time: { $lt: cursor.t } }, { event_time: cursor.t, _id: { $lt: cursor.id } }],
  };
}

async function defaultIsAllowed(params: Params): Promise<boolean> {
  // Only the caller's Authorization header may authenticate the ACL check; ignore any token-like params.
  const { AIO_COMMERCE_AUTH_IMS_TOKEN: _ignoredToken, AIO_COMMERCE_AUTH_IMS_API_KEY: _ignoredKey, ...safe } = params;
  const httpClient = new AdobeCommerceHttpClient(resolveCommerceHttpClientParams(safe, { tryForwardAuthProvider: true }));
  return getAdminUiPermissionClient({ httpClient, cacheTtlMs: 0 }).check(ACL_RESOURCE);
}

export function createMain(overrides: Partial<Dependencies> = {}) {
  const deps: Dependencies = {
    isAllowed: defaultIsAllowed,
    history: openDatabase,
    log: (entry) => console.error(JSON.stringify(entry)),
    ...overrides,
  };

  return async (params: Params): Promise<Reply> => {
    const customerId = parseCustomerId(params.customerId);
    const limit = parseLimit(params.limit);
    const cursor = decodeCursor(params.cursor);
    if (!customerId || limit === null || cursor === null) {
      return reply(400, { error: "invalid_request" });
    }

    let allowed: boolean;
    try {
      allowed = await deps.isAllowed(params);
    } catch (error) {
      deps.log({ operation: "welcome-history", phase: "acl_check", errorType: error instanceof Error ? error.name : "UnknownError" });
      return reply(403, { error: "forbidden" });
    }
    if (!allowed) return reply(403, { error: "forbidden" });

    const customerKey = deriveCustomerKey(customerId);
    let db: Awaited<ReturnType<Dependencies["history"]>>;
    try {
      db = await deps.history(params);
    } catch (error) {
      deps.log({ operation: "welcome-history", phase: "storage_open", customerKey, errorType: error instanceof Error ? error.name : "UnknownError" });
      return reply(503, { error: "storage_unavailable" });
    }

    try {
      const docs = await db.history
        .find(buildFilter(customerKey, cursor))
        .sort({ event_time: -1, _id: -1 })
        .limit(limit + 1)
        .toArray();
      const page = docs.slice(0, limit);
      return reply(200, {
        customer_id: customerId,
        attempts: page.map((doc) => ({
          attempt_id: doc.attempt_id,
          status: doc.status,
          capture_id: doc.capture_id,
          event_time: doc.event_time,
          received_at: doc.received_at,
          completed_at: doc.completed_at,
          error_category: doc.error_category,
        })),
        next_cursor: docs.length > limit ? encodeCursor(page[page.length - 1]) : null,
      });
    } catch (error) {
      deps.log({ operation: "welcome-history", phase: "history_read", customerKey, errorType: error instanceof Error ? error.name : "UnknownError" });
      return reply(503, { error: "storage_unavailable" });
    } finally {
      await db.close();
    }
  };
}

export const main = createMain();
