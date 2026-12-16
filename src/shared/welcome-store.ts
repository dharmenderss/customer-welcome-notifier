import { createHash } from "node:crypto";
import { generateAccessToken } from "@adobe/aio-lib-core-auth";
import libDb from "@adobe/aio-lib-db";
import type { DbCollection } from "@adobe/aio-lib-db";
import stateLib from "@adobe/aio-lib-state";

/** Must match `application.runtimeManifest.database.region` in app.config.yaml. */
export const DB_REGION = "amer";
export const HISTORY_COLLECTION = "welcome_delivery_history";
export const STATE_TTL_SECONDS = 365 * 24 * 60 * 60;
export const MAX_PAGE_SIZE = 50;
export const DEFAULT_PAGE_SIZE = 20;

export const ERROR_CATEGORIES = [
  "config_error",
  "capture_http_error",
  "invalid_capture_response",
  "update_http_error",
  "timeout",
  "network_error",
] as const;
export type ErrorCategory = (typeof ERROR_CATEGORIES)[number];
export type DeliveryStatus = "received" | "delivered" | "failed";

export type HistoryDocument = {
  _id: string;
  attempt_id: string;
  customer_key: string;
  status: DeliveryStatus;
  capture_id: string | null;
  event_time: string;
  received_at: string;
  completed_at: string | null;
  error_category: ErrorCategory | null;
};

export type CurrentRecord = {
  attempt_id: string;
  status: DeliveryStatus;
  capture_id: string | null;
  updated_at: string;
};

export const HISTORY_INDEXES = [
  { key: { attempt_id: 1 }, options: { name: "attempt_id_unique", unique: true } },
  { key: { customer_key: 1, event_time: -1 }, options: { name: "customer_key_event_time" } },
] as const;

const CUSTOMER_ID = /^[1-9]\d{0,19}$/;

/** Accepts a positive integer customer entity ID as a number or digit string. */
export function parseCustomerId(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && CUSTOMER_ID.test(value)) return value;
  return null;
}

const sha256 = (input: string) => createHash("sha256").update(input).digest("hex");

/** One-way customer key; never derived from the name or email. */
export const customerKey = (customerId: string) => sha256(`welcome-customer:v1:${customerId}`);

/** Deterministic attempt ID: the same customer creation always maps to the same attempt. */
export const attemptId = (customerId: string, createdAt: string) =>
  sha256(`welcome-attempt:v1:${customerId}:${createdAt}`);

export const stateKey = (key: string) => `welcome.${key}`;

/** MongoDB-compatible duplicate-key detection (E11000). */
export function isDuplicateKeyError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, message, httpStatusCode } = error as { code?: unknown; message?: unknown; httpStatusCode?: unknown };
  return code === 11000 || httpStatusCode === 409 || (typeof message === "string" && /E11000|duplicate key/i.test(message));
}

function isIndexExistsError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return code === 85 || code === 86 || (typeof message === "string" && /already exists/i.test(message));
}

export type HistoryCollection = Pick<
  DbCollection<HistoryDocument>,
  "insertOne" | "findOne" | "updateOne" | "find" | "createIndex"
>;

export async function ensureHistoryIndexes(history: HistoryCollection) {
  let created = 0;
  let existing = 0;
  for (const index of HISTORY_INDEXES) {
    try {
      await history.createIndex({ ...index.key }, { ...index.options });
      created++;
    } catch (error) {
      if (!isIndexExistsError(error)) throw error;
      existing++;
    }
  }
  return { created, existing };
}

export type OpenDatabase = { history: HistoryCollection; close: () => Promise<void> };

function firstOf(value: unknown): string | undefined {
  if (Array.isArray(value)) return typeof value[0] === "string" ? value[0] : undefined;
  if (typeof value !== "string" || !value) return undefined;
  if (value.startsWith("[")) {
    try {
      return firstOf(JSON.parse(value));
    } catch {
      return undefined;
    }
  }
  return value;
}

function listOf(value: unknown): string[] | undefined {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  if (typeof value !== "string" || !value) return undefined;
  if (value.startsWith("[")) {
    try {
      return listOf(JSON.parse(value));
    } catch {
      return undefined;
    }
  }
  return value.split(",").map((s) => s.trim()).filter(Boolean);
}

/**
 * Resolves S2S credentials: `__ims_oauth_s2s` (include-ims-credentials annotation) for app actions, or the
 * `AIO_COMMERCE_AUTH_IMS_*` inputs for the generated installation action, whose annotations lib-app manages.
 */
export function imsTokenParams(params: Record<string, unknown>): Record<string, unknown> {
  if (params.__ims_oauth_s2s) return params;
  const clientSecret = firstOf(params.AIO_COMMERCE_AUTH_IMS_CLIENT_SECRETS);
  if (typeof params.AIO_COMMERCE_AUTH_IMS_CLIENT_ID !== "string" || !clientSecret ||
      typeof params.AIO_COMMERCE_AUTH_IMS_ORG_ID !== "string") return params;
  return {
    client_id: params.AIO_COMMERCE_AUTH_IMS_CLIENT_ID,
    client_secret: clientSecret,
    org_id: params.AIO_COMMERCE_AUTH_IMS_ORG_ID,
    scopes: listOf(params.AIO_COMMERCE_AUTH_IMS_SCOPES) ?? [],
  };
}

/** Opens Database Storage with the action's IMS S2S credentials. */
export async function openDatabase(params: Record<string, unknown>): Promise<OpenDatabase> {
  const token = await generateAccessToken(imsTokenParams(params) as unknown as Parameters<typeof generateAccessToken>[0]);
  const db = await libDb.init({ token: token.access_token, region: DB_REGION });
  const client = await db.connect();
  return {
    history: client.collection<HistoryDocument>(HISTORY_COLLECTION),
    close: async () => {
      try {
        await client.close();
      } catch {
        // closing is best-effort
      }
    },
  };
}

export type CurrentStore = {
  put: (key: string, record: CurrentRecord) => Promise<void>;
  get: (key: string) => Promise<CurrentRecord | null>;
};

export async function openState(): Promise<CurrentStore> {
  const state = await stateLib.init({ region: DB_REGION });
  return {
    put: async (key, record) => {
      await state.put(stateKey(key), JSON.stringify(record), { ttl: STATE_TTL_SECONDS });
    },
    get: async (key) => {
      const entry = await state.get(stateKey(key));
      return entry?.value ? (JSON.parse(entry.value) as CurrentRecord) : null;
    },
  };
}
