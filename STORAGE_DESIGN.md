# Storage design — welcome delivery history

| Concern | Service | Why |
|---|---|---|
| Current delivery status per customer | **App Builder State** (`@adobe/aio-lib-state`) | Key-value, single latest record, TTL |
| Queryable, append-only attempt history | **App Builder Database Storage** (`@adobe/aio-lib-db`) | Indexed queries, sorting, pagination |

## Database
- Region: **`amer`** — set once in `app.config.yaml` (`application.runtimeManifest.database.region`) and
  passed to every `libDb.init()` call (`src/shared/welcome-store.ts`).
- Provisioning: `auto-provision: true` (provisioned by `aio app deploy`).
- Credentials: the notify handler and history action open the database with `include-ims-credentials: true`.
  The generated installation action's annotations are owned by `aio-commerce-lib-app` (regeneration strips
  manual annotations, which the CI drift check would flag), so the setup step maps the installation action's
  existing `AIO_COMMERCE_AUTH_IMS_*` inputs to S2S credentials instead (`imsTokenParams`).
- Requires the **App Builder Data Services** API (and **I/O Management API** for activity logs) on the workspace.

### Collection `welcome_delivery_history`
```json
{
  "_id": "<attempt_id>",
  "attempt_id": "<sha256 hex>",
  "customer_key": "<sha256 hex>",
  "status": "received | delivered | failed",
  "capture_id": "<string | null>",
  "event_time": "<ISO-8601 created_at>",
  "received_at": "<ISO-8601>",
  "completed_at": "<ISO-8601 | null>",
  "error_category": "<bounded enum | null>"
}
```

### Indexes
| Name | Keys | Options |
|---|---|---|
| `attempt_id_unique` | `{ attempt_id: 1 }` | `unique: true` |
| `customer_key_event_time` | `{ customer_key: 1, event_time: -1 }` | — |

`_id` is also the attempt ID, so `insertOne` doubles as an atomic claim.
Indexes are created idempotently by the custom installation step `scripts/setup-welcome-history.ts`.

## State
- Key: `welcome.<customer_key>`; value: `{ attempt_id, status, capture_id, updated_at }` (JSON); TTL 365 days.
- State mirrors the latest attempt; Database Storage is the source of truth for the claim.

## Queries
History reads use only server-built filters from validated scalars:
`{ customer_key }` plus an optional cursor `{ event_time < t } OR { event_time = t AND _id < id }`;
sorted `{ event_time: -1, _id: -1 }`, page size 1–50 (default 20).
No caller-supplied filter object ever reaches the database client.
