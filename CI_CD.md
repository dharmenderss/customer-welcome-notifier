# CI/CD — Customer Welcome Notifier

Workflows start from Adobe's `aio app add ci` scaffold (commit `ci: scaffold Adobe App Builder workflows`) and keep
Adobe's `aio-cli-setup-action` / `aio-apps-action` with their OAuth S2S (`oauth_sts`) contract. Hardening is a
separate, reviewable commit.

## Job graph
```text
pull_request ─┬─ checks (all PRs, incl. forks; no secrets)
              │    gitleaks (full history) → npm ci → npm test → typecheck → lib-app artifact drift check
              └─ aio-test (same-repo PRs only; needs checks; env: stage, deployment: false)
                   aio app build → aio app test                      (no deploy, no reviewer, no Production)

push main / workflow_dispatch(ref) ── validate (no secrets) ── deploy (env: stage-deploy, reviewers)
                                       ref ∈ main, gitleaks,       aio app build → aio app deploy (Stage)
                                       tests, drift, evidence       → step-summary evidence

release (published) ── evidence (Stage + rollback run links) ── validate ── deploy (env: production, reviewers)
```
Concurrency: one run per PR (`cancel-in-progress`), one Stage deployment at a time
(`appbuilder-stage-workspace`, never cancelled), one Production deployment at a time.

## Threat analysis
| Threat | Control |
|---|---|
| Fork PR exfiltrates Stage credentials | Fork PRs only run `checks` (no secrets). `aio-test` requires `head.repo == repo`. `pull_request_target` is never used. |
| PR tests blocked or turned into deployments | `pr_test` uses `stage` with `deployment: false` and **no** reviewers; deploy approval lives on `stage-deploy`. |
| Unreviewed code reaches Stage | Deploy job requires `stage-deploy` reviewer approval; `workflow_dispatch` refs must be ancestors of `main`. |
| Production deployed by accident | Only `release: released` triggers it; requires `production` reviewers and Stage + rollback evidence links. No PR/Stage job references `production`. |
| Two deploys race on one workspace | Workspace-scoped `concurrency` groups with `cancel-in-progress: false`. |
| Compromised/mutable third-party action | All actions pinned to commit SHAs (tag in a comment). |
| Token reuse by later steps | `permissions: contents: read`; `persist-credentials: false` on checkout. |
| Credentials committed or uploaded | gitleaks over full history on every PR/deploy; `.env`, `.aio`, `workspace.json` git-ignored; only `test-results.txt` is uploaded. |
| Generated App Management artifacts drift from `app.commerce.config.ts` | `aio-commerce-lib-app generate all` + `git diff --exit-code` fails the run. |

## Environments and secrets
| Environment | Used by | Reviewers | Values |
|---|---|---|---|
| `stage` | `pr_test.yml` → `aio-test` | none | Stage workspace contract |
| `stage-deploy` | `deploy_stage.yml` → `deploy` | **required** | same Stage workspace contract |
| `production` | `deploy_prod.yml` → `deploy` | **required** | Production workspace contract (not populated in Lab 10) |

Secret names (exactly as referenced): `CLIENTID`, `CLIENTSECRET`, `TECHNICALACCID`, `TECHNICALACCEMAIL`,
`IMSORGID`, `SCOPES`, `AIO_RUNTIME_NAMESPACE`, `AIO_RUNTIME_AUTH`, `AIO_PROJECT_ID`, `AIO_PROJECT_NAME`,
`AIO_PROJECT_ORG_ID`, `AIO_PROJECT_WORKSPACE_ID`, `AIO_PROJECT_WORKSPACE_NAME`,
`AIO_PROJECT_WORKSPACE_DETAILS_SERVICES`, `AIO_COMMERCE_CONFIG_ENCRYPTION_KEY`.
Variables: `LOG_LEVEL`, `AIO_COMMERCE_API_BASE_URL`, `AIO_PROJECT_TITLE`, `AIO_PROJECT_ORG_NAME`,
`AIO_PROJECT_WORKSPACE_TITLE` (read by lib-app's post-app-deploy hook, with `IMSORGID` as `AIO_PROJECT_ORG_IMS__ORG__ID`).

Values are entered directly in GitHub Settings by the credential owner — never in prompts, issues, PRs or logs.
`AIO_PROJECT_WORKSPACE_DETAILS_SERVICES` must come from a `workspace.json` downloaded **after** App Builder Data
Services and I/O Management API were added. Delete local credential exports after configuring GitHub.

## Credential ownership and rotation
| Environment | Owner | Created | Next rotation | Revocation |
|---|---|---|---|---|
| `stage` / `stage-deploy` | Dharmender Sharma | 2026-12-16 | 2027-03-16 (90 days) | Developer Console → Stage → OAuth S2S → rotate client secret; update both environments; re-run Stage deploy |
| `production` | (release owner) | — | — | — |

## Extension point publishing
Stage deploys **publish** extension points (Adobe's scaffold used `noPublish: true`). Without it the
`commerce/backend-ui/2` point never reaches App Registry and the Admin UI SDK logs
"could not resolve app-config URL from App Registry" — the mass action never appears.

## Stage verification (after every Stage deploy)
1. Commerce Admin → Apps → App Management: reinstall if `app.commerce.config.ts` changed.
2. Register a synthetic customer; recover the capture via `https://aisenseapi.com/services/v1/webhook_capture/<capture_id>`.
3. Redeliver the same event; confirm one State record, one history attempt, and no second capture.
4. Customers grid → select the customer → **View welcome delivery history**.
5. Inspect activation logs: no names, emails, raw events or credentials.

## Rollback
1. `git log --oneline -2` → record current and previous known-good SHAs.
2. Actions → **Deploy to Stage** → *Run workflow* with `ref=<previous SHA>`; approve on `stage-deploy`.
3. Reinstall in App Management if generated artifacts differ; repeat Stage verification; save the run URL.
4. Re-run with `ref=<current SHA>` to restore; verify again. Never use a local emergency deploy as the rehearsal.
