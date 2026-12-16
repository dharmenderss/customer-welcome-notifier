import { useMassActionContext, useHostConnection, useIms } from "@adobe/aio-commerce-lib-admin-ui/web";
import {
  Button,
  Cell,
  Column,
  Content,
  Heading,
  InlineAlert,
  ProgressCircle,
  Row,
  StatusLight,
  TableBody,
  TableHeader,
  TableView,
  Text,
} from "@react-spectrum/s2";
import { useCallback, useEffect, useState } from "react";

import actions from "#web/config.json";

type Attempt = {
  attempt_id: string;
  status: "received" | "delivered" | "failed";
  capture_id: string | null;
  event_time: string;
  completed_at: string | null;
  error_category: string | null;
};
type Page = { attempts: Attempt[]; next_cursor: string | null };
type LoadState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; attempts: Attempt[]; nextCursor: string | null; loadingMore: boolean };

const HISTORY_URL = (actions as Record<string, string>)["welcome-history/history"];
const CUSTOMER_ID = /^[1-9]\d{0,19}$/;
const STATUS_VARIANT = { delivered: "positive", failed: "negative", received: "notice" } as const;

/** Mass-action view: shows the newest welcome delivery attempts for exactly one selected customer. */
export function WelcomeHistoryPage() {
  const ims = useIms();
  const selection = useMassActionContext();
  const host = useHostConnection();
  const [state, setState] = useState<LoadState>({ kind: "loading" });

  const selectedIds = selection.data?.selectedIds ?? [];
  const customerId = selectedIds.length === 1 && CUSTOMER_ID.test(selectedIds[0]) ? selectedIds[0] : null;

  const load = useCallback(
    async (cursor?: string): Promise<Page> => {
      if (!ims.data || !customerId) throw new Error("Missing Admin context");
      const url = new URL(HISTORY_URL);
      url.searchParams.set("customerId", customerId);
      if (cursor) url.searchParams.set("cursor", cursor);
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${ims.data.imsToken}`, "x-gw-ims-org-id": ims.data.imsOrgId },
      });
      if (response.status === 403) throw new Error("You do not have permission to view welcome delivery history.");
      if (!response.ok) throw new Error("Welcome delivery history is temporarily unavailable.");
      return (await response.json()) as Page;
    },
    [ims.data, customerId],
  );

  useEffect(() => {
    if (!customerId) return;
    let cancelled = false;
    load()
      .then((page) => !cancelled && setState({ kind: "ready", attempts: page.attempts, nextCursor: page.next_cursor, loadingMore: false }))
      .catch((error: Error) => !cancelled && setState({ kind: "error", message: error.message }));
    return () => {
      cancelled = true;
    };
  }, [customerId, load]);

  const loadMore = async () => {
    if (state.kind !== "ready" || !state.nextCursor) return;
    setState({ ...state, loadingMore: true });
    try {
      const page = await load(state.nextCursor);
      setState({ kind: "ready", attempts: [...state.attempts, ...page.attempts], nextCursor: page.next_cursor, loadingMore: false });
    } catch (error) {
      setState({ kind: "error", message: (error as Error).message });
    }
  };

  const close = () => host.actions?.close();

  if (ims.error || selection.error) {
    return (
      <InlineAlert variant="negative">
        <Heading>Open this view from the Customers grid</Heading>
        <Content>Select one customer and choose “View welcome delivery history”.</Content>
      </InlineAlert>
    );
  }
  if (!customerId) {
    return (
      <InlineAlert variant="notice">
        <Heading>Select exactly one customer</Heading>
        <Content>Welcome delivery history is shown for a single customer at a time.</Content>
      </InlineAlert>
    );
  }

  return (
    <main style={{ padding: 24, display: "grid", gap: 16 }}>
      <Heading level={1}>Welcome delivery history — customer #{customerId}</Heading>
      {state.kind === "loading" && <ProgressCircle aria-label="Loading delivery history" isIndeterminate />}
      {state.kind === "error" && (
        <InlineAlert variant="negative">
          <Heading>Could not load history</Heading>
          <Content>{state.message}</Content>
        </InlineAlert>
      )}
      {state.kind === "ready" && state.attempts.length === 0 && (
        <InlineAlert variant="informative">
          <Heading>No attempts yet</Heading>
          <Content>No welcome notification has been attempted for this customer.</Content>
        </InlineAlert>
      )}
      {state.kind === "ready" && state.attempts.length > 0 && (
        <TableView aria-label="Welcome delivery attempts (newest first)">
          <TableHeader>
            <Column isRowHeader>Event time</Column>
            <Column>Status</Column>
            <Column>Capture ID</Column>
            <Column>Completed</Column>
            <Column>Error</Column>
          </TableHeader>
          <TableBody>
            {state.attempts.map((attempt) => (
              <Row key={attempt.attempt_id}>
                <Cell>{new Date(attempt.event_time).toLocaleString()}</Cell>
                <Cell>
                  <StatusLight variant={STATUS_VARIANT[attempt.status]}>{attempt.status}</StatusLight>
                </Cell>
                <Cell>{attempt.capture_id ?? "—"}</Cell>
                <Cell>{attempt.completed_at ? new Date(attempt.completed_at).toLocaleString() : "—"}</Cell>
                <Cell>{attempt.error_category ?? "—"}</Cell>
              </Row>
            ))}
          </TableBody>
        </TableView>
      )}
      <div style={{ display: "flex", gap: 8 }}>
        {state.kind === "ready" && state.nextCursor && (
          <Button variant="secondary" onPress={loadMore} isPending={state.loadingMore}>
            Load older attempts
          </Button>
        )}
        <Button variant="accent" onPress={close}>
          <Text>Close</Text>
        </Button>
      </div>
    </main>
  );
}
