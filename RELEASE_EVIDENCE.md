# Release evidence — Customer Welcome Notifier v1.2.0 (Stage)

**Decision requested:** hold at Stage. Production has **not** been deployed and must not be until a release is
explicitly approved (GitHub Release → `production` environment reviewers).

| Item | Value |
|---|---|
| App | `customer-welcome-notifier` v1.2.0 (`app.commerce.config.ts`) |
| Repository | https://github.com/dharmenderss/customer-welcome-notifier |
| Release candidate commit | `4f2347c` (main) |
| App Builder | org ACCS - PM and Engineering · project Customer Welcome Notifier · workspace **Stage** · namespace `3117813-customerwelcomenotif-stage` |
| Commerce | ACCS sandbox `MFSXoZpswoH6oom8cDJNDH` — App Management: **Installed v1.2.0** |

## 1. Approved blueprint
Commerce Developer Agent project `proj-4248ccb4-84fc-46ef-8efe-752b6a3fd32c`, blueprint **v2** approved
(configurable `welcome_service_url`, event `observer.customer_save_commit_after`, fields `id`, `email`,
`created_at`, `updated_at`).

## 2. Provenance: baseline vs team changes
| Commit | Origin |
|---|---|
| `f55ac21` Scaffold from the Commerce Developer Agent | **Untouched CDA export** (baseline) |
| `6f50d63` .gitignore | Team |
| `4af8922` data boundary + storage design | Team |
| `0a54e6c` adminUi + install step config | Team |
| `8354b76` chore(generated): `aio-commerce-lib-app generate all` | **Generated** |
| `87e6299`, `9aa8312`, `4326595` implementation, tests, install-credential mapping | Team |
| `660d7dc` ci: scaffold (`aio app add ci`, unmodified) | **Generated** |
| hardening commits, PRs #1–#4 | Team (reviewed via PR) |

`git diff --stat f55ac21 4f2347c` (excluding lockfile): 33 files changed, +1890 / −73.

## 3. Data inventory
See [DATA_BOUNDARY.md](DATA_BOUNDARY.md) and [STORAGE_DESIGN.md](STORAGE_DESIGN.md).
- Leaves the app: `email`, `created_at` → configured HTTPS welcome service only.
- Stored: `attempt_id` and `customer_key` (SHA-256, one-way), `status`, `capture_id`, timestamps, bounded `error_category`.
- Never stored or logged: names, emails, raw events, tokens, upstream response bodies.

## 4. Tests and build (commit `4f2347c`)
| Command | Result |
|---|---|
| `npm test` | ✅ 30/30 pass |
| `aio app test` | ✅ 4/4 (application hook runs the node:test suite) |
| `npm run typecheck:actions` | ✅ |
| `aio app build` | ✅ (local and in every CI run) |
| `npx aio-commerce-lib-app generate all && git diff --exit-code` | ✅ no drift |
| `gitleaks git .` (full history) | ✅ no leaks |
| `yamllint` / `actionlint` on workflows | ✅ |

## 5. CI/CD evidence
| Run | What it proves |
|---|---|
| PR #1 checks — run 49837227863 | Credential-free checks + trusted `aio app test` (30/30) pass; **0 deployments, 0 reviewer pauses, no Production access** |
| Stage 49842895853 | Reviewer-gated deploy (approved by dharmenderss); DB provisioned `amer` |
| Stage 49846420187 | `upgradeMode: auto` — "App upgrade completed" in the gated run |
| Stage 49852981941 | Extension points published incl. `commerce/backend-ui/2` |
| **Rollback** 49857883377 | `workflow_dispatch ref=ac311bd` (previous known-good) — approved, deployed, smoke-tested |
| **Restore** 49859083128 | `workflow_dispatch ref=4f2347c` (current) — approved, deployed, smoke-tested |

Run URLs: `https://github.com/dharmenderss/customer-welcome-notifier/actions/runs/<id>`.

## 6. Stage installation and smoke test
- App Management: Unassociate (v1.1.0) → Associate → **Install v1.2.0** — Events ✅, Admin UI mass action ✅,
  custom step `setup-welcome-history` ✅.
- Synthetic customer #57 `lab10-welcome-1797440592@example.com`:
  - welcomed once — capture `6c6e238e-7b37-47c7-a9e3-fbce815f76cc` received `{email, created_at "2026-12-16 17:03:17"}`;
  - redelivered identical event → `skipped: duplicate`, same `attempt_id` (before and after rollback/restore);
  - Commerce's duplicate events → still **1** history document.
- Admin → Customers → **View welcome delivery history** → newest-first table for #57, Close returns to grid.

## 7. State and Database Storage verification
- Database `amer`: collection `welcome_delivery_history`, indexes `attempt_id_unique` (unique) and
  `customer_key_event_time`; `aio app db document count` = 1.
- State: exactly one `welcome.<customer_key>` record — `delivered`, same `attempt_id`/`capture_id`, TTL 365 days.
- Activation logs/results scanned: 0 matches for email, name, bearer/access tokens, client secrets.

## 8. Review report — known issues and decisions
| # | Finding | Status |
|---|---|---|
| 1 | Admin mass-action view spins inside the Experience Cloud unified shell; works in Admin opened directly | Open — platform behaviour, report via feedback |
| 2 | lib-app regenerates installation-action annotations → DB setup step maps `AIO_COMMERCE_AUTH_IMS_*` inputs instead of `include-ims-credentials` | Accepted, documented |
| 3 | Adobe scaffold `noPublish: true` on Stage prevented backend-ui/2 registration | Fixed (PR #4) |
| 4 | `aio-apps-action` `test` command runs `jest ./test` (vacuous) | Fixed — CI runs `aio app test` |
| 5 | Post-deploy hook needed `project.org.ims_org_id` + titles | Fixed (PR #2) |
| 6 | lib-app default `upgradeMode: manual` plans but never applies upgrades | Fixed — `auto` (PR #3) |
| 7 | Repo made public so GitHub Free allows environment reviewers | Accepted (no secrets in history) |
| 8 | Failed attempts are not retried (fire-and-forget by requirement) | Accepted |

## 9. Credentials and ownership
| Environment | Owner | Created | Next rotation | Revocation |
|---|---|---|---|---|
| `stage` / `stage-deploy` | Dharmender Sharma | 2026-12-16 | 2027-03-16 | Developer Console → Stage → OAuth S2S → rotate secret; rerun `scripts/github-env-secrets.sh`; redeploy |
| `production` | not populated | — | — | — |

Secrets were entered by the owner (`scripts/github-env-secrets.sh`); values never passed through an agent, PR or log.

## 10. Production
`Deploy to Production`: **0 runs**, **0 production deployments**, **0 releases**. Gate requires a published
Release whose notes contain `Stage run: <url>` and `Rollback run: <url>`, plus `production` reviewer approval.
