import { initialize, getConfigurationByKey, byCodeAndLevel } from "@adobe/aio-commerce-lib-config";
import schema from "../../../commerce-configuration-1/.generated/configuration-schema.json" with { type: "json" };

type EventParams = { data?: { value?: { id?: unknown; email?: unknown; created_at?: unknown; updated_at?: unknown } } };
type Reply = { statusCode: number; body: Record<string, unknown> };
type Configuration = { config?: { value?: unknown } | null };
type Dependencies = {
  init: () => unknown;
  read: () => Promise<Configuration>;
  post: typeof fetch;
  log: (entry: Record<string, unknown>) => void;
};

const defaultUrl = schema.find((field) => field.name === "welcome_service_url")?.default;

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

/** Makes one attempt at each step; never logs HTTP response bodies (which could contain PII). */
export function createMain(overrides: Partial<Dependencies> = {}) {
  const deps: Dependencies = {
    init: () => initialize({ schema: schema as Parameters<typeof initialize>[0]["schema"] }),
    read: () => getConfigurationByKey("welcome_service_url", byCodeAndLevel("global", "global")),
    post: fetch,
    log: (entry) => console.error(JSON.stringify(entry)),
    ...overrides,
  };

  return async (params: EventParams): Promise<Reply> => {
    const value = params?.data?.value;
    const customerId = (typeof value?.id === "number" && Number.isSafeInteger(value.id)) ||
      (typeof value?.id === "string" && /^\d{1,20}$/.test(value.id)) ? String(value.id) : "unknown";
    const record = (phase: string, errorType: string) => deps.log({ operation: "notify-customer-welcome", phase, customerId, errorType });

    if (!value || typeof value.created_at !== "string" || !value.created_at.trim() ||
        typeof value.updated_at !== "string" || !value.updated_at.trim() ||
        typeof value.email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.email)) {
      record("event_validation", "invalid_payload");
      return { statusCode: 200, body: { skipped: true, reason: "invalid_payload" } };
    }
    if (value.created_at !== value.updated_at) {
      return { statusCode: 200, body: { skipped: true, reason: "customer_updated" } };
    }

    let configured: Configuration;
    try {
      await deps.init();
      configured = await deps.read();
    } catch (error) {
      record("config_read", error instanceof Error ? error.name : "UnknownError");
      return { statusCode: 200, body: { skipped: true, reason: "configuration_error" } };
    }
    const url = httpsUrl(configured?.config == null ? defaultUrl : configured.config.value);
    if (!url) {
      record("config_validation", "invalid_url");
      return { statusCode: 200, body: { skipped: true, reason: "configuration_error" } };
    }

    let captureId: string;
    let updateUrl: string;
    try {
      const response = await deps.post(url, { method: "POST", body: "", signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error("capture_http_error");
      const capture: unknown = await response.json();
      if (!capture || typeof capture !== "object" || !("capture_id" in capture) ||
          !("update_url" in capture) ||
          (typeof capture.capture_id !== "string" && typeof capture.capture_id !== "number") ||
          !String(capture.capture_id).trim()) throw new Error("invalid_capture_response");
      const validUpdateUrl = httpsUrl(capture.update_url);
      if (!validUpdateUrl) throw new Error("invalid_update_url");
      captureId = String(capture.capture_id);
      updateUrl = validUpdateUrl;
    } catch (error) {
      record("capture_session", error instanceof Error ? error.name : "UnknownError");
      return { statusCode: 502, body: { error: "welcome_service_error" } };
    }

    try {
      const response = await deps.post(updateUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: value.email, created_at: value.created_at }),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error("update_http_error");
    } catch (error) {
      record("send_welcome", error instanceof Error ? error.name : "UnknownError");
      return { statusCode: 502, body: { error: "welcome_service_error" } };
    }
    return { statusCode: 200, body: { capture_id: captureId } };
  };
}

export const main = createMain();
