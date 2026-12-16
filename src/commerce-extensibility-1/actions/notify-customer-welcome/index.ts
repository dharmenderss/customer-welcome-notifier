import { initialize, getConfigurationByKey, byCodeAndLevel } from "@adobe/aio-commerce-lib-config";
import schema from "../../../commerce-configuration-1/.generated/configuration-schema.json" with { type: "json" };
import {
  attemptId as deriveAttemptId,
  customerKey as deriveCustomerKey,
  isDuplicateKeyError,
  openDatabase,
  openState,
  parseCustomerId,
  type CurrentStore,
  type ErrorCategory,
  type HistoryCollection,
  type HistoryDocument,
} from "../../../shared/welcome-store.ts";

type EventParams = Record<string, unknown> & {
  data?: { value?: { id?: unknown; email?: unknown; created_at?: unknown; updated_at?: unknown } };
};
type Reply = { statusCode: number; body: Record<string, unknown> };
type Configuration = { config?: { value?: unknown } | null };
type Stores = { history: HistoryCollection; current: CurrentStore; close: () => Promise<void> };
type Dependencies = {
  init: () => unknown;
  read: () => Promise<Configuration>;
  post: typeof fetch;
  log: (entry: Record<string, unknown>) => void;
  stores: (params: Record<string, unknown>) => Promise<Stores>;
  now: () => Date;
};

/** Commerce can stamp `updated_at` up to a second after `created_at` when an account is created. */
export const NEW_CUSTOMER_TOLERANCE_MS = 2000;

const defaultUrl = schema.find((field) => field.name === "welcome_service_url")?.default;
const COMMERCE_TIMESTAMP = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?Z?$/;

function httpsUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" || !parsed.hostname || parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/** Parses Commerce's UTC `YYYY-MM-DD HH:MM:SS` timestamps. */
function parseCommerceTime(value: unknown): number | null {
  if (typeof value !== "string" || !COMMERCE_TIMESTAMP.test(value.trim())) return null;
  const iso = value.trim().replace(" ", "T");
  const ms = Date.parse(iso.endsWith("Z") ? iso : `${iso}Z`);
  return Number.isNaN(ms) ? null : ms;
}

class DeliveryError extends Error {
  readonly category: ErrorCategory;
  constructor(category: ErrorCategory) {
    super(category);
    this.category = category;
  }
}

function categorize(error: unknown, fallback: ErrorCategory): ErrorCategory {
  if (error instanceof DeliveryError) return error.category;
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return "timeout";
  if (error instanceof TypeError) return "network_error";
  return fallback;
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : "UnknownError");

async function defaultStores(params: Record<string, unknown>): Promise<Stores> {
  const db = await openDatabase(params);
  try {
    return { history: db.history, current: await openState(), close: db.close };
  } catch (error) {
    await db.close();
    throw error;
  }
}

/**
 * Makes at most one welcome call per customer creation; never logs HTTP response bodies or PII.
 * Database Storage holds the atomic claim (unique attempt ID) and history; State mirrors the latest status.
 */
export function createMain(overrides: Partial<Dependencies> = {}) {
  const deps: Dependencies = {
    init: () => initialize({ schema: schema as Parameters<typeof initialize>[0]["schema"] }),
    read: () => getConfigurationByKey("welcome_service_url", byCodeAndLevel("global", "global")),
    post: fetch,
    log: (entry) => console.error(JSON.stringify(entry)),
    stores: defaultStores,
    now: () => new Date(),
    ...overrides,
  };

  return async (params: EventParams): Promise<Reply> => {
    const value = params?.data?.value;
    const customerId = parseCustomerId(value?.id);
    const customerKey = customerId ? deriveCustomerKey(customerId) : "unknown";
    const record = (phase: string, errorType: string, extra: Record<string, unknown> = {}) =>
      deps.log({ operation: "notify-customer-welcome", phase, customerKey, errorType, ...extra });

    const createdAt = parseCommerceTime(value?.created_at);
    const updatedAt = parseCommerceTime(value?.updated_at);
    if (!value || createdAt === null || updatedAt === null ||
        typeof value.email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.email)) {
      record("event_validation", "invalid_payload");
      return { statusCode: 200, body: { skipped: true, reason: "invalid_payload" } };
    }
    if (Math.abs(updatedAt - createdAt) > NEW_CUSTOMER_TOLERANCE_MS) {
      return { statusCode: 200, body: { skipped: true, reason: "customer_updated" } };
    }
    if (!customerId) {
      // Without an entity ID there is no deterministic attempt key; the sibling event carrying `id` delivers.
      record("event_validation", "missing_customer_id");
      return { statusCode: 200, body: { skipped: true, reason: "missing_customer_id" } };
    }
    const email = value.email;
    const createdAtRaw = String(value.created_at).trim();

    let configured: Configuration;
    try {
      await deps.init();
      configured = await deps.read();
    } catch (error) {
      record("config_read", errorName(error));
      return { statusCode: 200, body: { skipped: true, reason: "configuration_error" } };
    }
    const url = httpsUrl(configured?.config == null ? defaultUrl : configured.config.value);
    if (!url) {
      record("config_validation", "invalid_url");
      return { statusCode: 200, body: { skipped: true, reason: "configuration_error" } };
    }

    const attemptId = deriveAttemptId(customerId, createdAtRaw);
    let stores: Stores;
    try {
      stores = await deps.stores(params);
    } catch (error) {
      record("storage_open", errorName(error), { attemptId });
      return { statusCode: 500, body: { error: "storage_unavailable", attempt_id: attemptId } };
    }

    try {
      const receivedAt = deps.now().toISOString();
      const attempt: HistoryDocument = {
        _id: attemptId,
        attempt_id: attemptId,
        customer_key: customerKey,
        status: "received",
        capture_id: null,
        event_time: new Date(createdAt).toISOString(),
        received_at: receivedAt,
        completed_at: null,
        error_category: null,
      };
      try {
        await stores.history.insertOne(attempt);
      } catch (error) {
        if (isDuplicateKeyError(error)) {
          return { statusCode: 200, body: { skipped: true, reason: "duplicate", attempt_id: attemptId } };
        }
        record("history_claim", errorName(error), { attemptId });
        return { statusCode: 500, body: { error: "storage_unavailable", attempt_id: attemptId } };
      }

      const finish = async (status: "delivered" | "failed", captureId: string | null, category: ErrorCategory | null) => {
        const completedAt = deps.now().toISOString();
        try {
          await stores.history.updateOne(
            { _id: attemptId },
            { $set: { status, capture_id: captureId, completed_at: completedAt, error_category: category } },
          );
        } catch (error) {
          record("history_update", errorName(error), { attemptId });
        }
        try {
          await stores.current.put(customerKey, { attempt_id: attemptId, status, capture_id: captureId, updated_at: completedAt });
        } catch (error) {
          record("state_write", errorName(error), { attemptId });
        }
      };

      let captureId: string;
      let updateUrl: string;
      try {
        const response = await deps.post(url, { method: "POST", body: "", signal: AbortSignal.timeout(5000) });
        if (!response.ok) throw new DeliveryError("capture_http_error");
        const capture: unknown = await response.json();
        if (!capture || typeof capture !== "object" || !("capture_id" in capture) ||
            !("update_url" in capture) ||
            (typeof capture.capture_id !== "string" && typeof capture.capture_id !== "number") ||
            !String(capture.capture_id).trim()) throw new DeliveryError("invalid_capture_response");
        const validUpdateUrl = httpsUrl(capture.update_url);
        if (!validUpdateUrl) throw new DeliveryError("invalid_capture_response");
        captureId = String(capture.capture_id);
        updateUrl = validUpdateUrl;
      } catch (error) {
        const category = categorize(error, "invalid_capture_response");
        record("capture_session", category, { attemptId });
        await finish("failed", null, category);
        return { statusCode: 502, body: { error: "welcome_service_error", attempt_id: attemptId } };
      }

      try {
        const response = await deps.post(updateUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email, created_at: createdAtRaw }),
          signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) throw new DeliveryError("update_http_error");
      } catch (error) {
        const category = categorize(error, "update_http_error");
        record("send_welcome", category, { attemptId });
        await finish("failed", captureId, category);
        return { statusCode: 502, body: { error: "welcome_service_error", attempt_id: attemptId } };
      }

      await finish("delivered", captureId, null);
      return { statusCode: 200, body: { capture_id: captureId, attempt_id: attemptId, processed: true } };
    } finally {
      await stores.close();
    }
  };
}

export const main = createMain();
