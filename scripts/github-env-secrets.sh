#!/usr/bin/env bash
# Populates the GitHub Environment secrets expected by .github/workflows from a Developer Console workspace.json.
# Run it yourself (the credential owner). Values are piped to `gh secret set` and never printed.
#   usage: scripts/github-env-secrets.sh <workspace.json> <environment> [<environment> ...]
#   e.g.   scripts/github-env-secrets.sh ~/Downloads/CustomerWelcomeNotif-3117813-Stage.json stage stage-deploy
# Afterwards delete the downloaded workspace.json.
set -euo pipefail

file="${1:?workspace.json path required}"
shift
[ "$#" -ge 1 ] || { echo "at least one environment name required" >&2; exit 1; }
repo="$(gh repo view --json nameWithOwner -q .nameWithOwner)"

services="$(jq -c '.project.workspace.details.services | map(.code) | (index("AdobeIOManagementAPISDK") != null) and (index("AppBuilderDataServicesSDK") != null)' "$file")"
[ "$services" = "true" ] || { echo "workspace.json lacks I/O Management API or App Builder Data Services; download a fresh one" >&2; exit 1; }

cred='.project.workspace.details.credentials[] | select(.integration_type == "oauth_server_to_server") | .oauth_server_to_server'
ns='.project.workspace.details.runtime.namespaces[0]'
declare -a names=(CLIENTID CLIENTSECRET TECHNICALACCID TECHNICALACCEMAIL IMSORGID SCOPES
  AIO_RUNTIME_NAMESPACE AIO_RUNTIME_AUTH AIO_PROJECT_ID AIO_PROJECT_NAME AIO_PROJECT_ORG_ID
  AIO_PROJECT_WORKSPACE_ID AIO_PROJECT_WORKSPACE_NAME AIO_PROJECT_WORKSPACE_DETAILS_SERVICES)
declare -a paths=("$cred.client_id" "$cred.client_secrets[0]" "$cred.technical_account_id" "$cred.technical_account_email"
  ".project.org.ims_org_id" "$cred.scopes | join(\",\")" "$ns.name" "$ns.auth" ".project.id" ".project.name" ".project.org.id"
  ".project.workspace.id" ".project.workspace.name" ".project.workspace.details.services | tojson")

# One encryption key per workspace, shared by its environments (stage and stage-deploy target the same workspace).
encryption_key="$(openssl rand -hex 32)"

for env in "$@"; do
  for ((i = 0; i < ${#names[@]}; i++)); do
    jq -er "${paths[$i]}" "$file" | gh secret set "${names[$i]}" -R "$repo" -e "$env" >/dev/null
  done
  printf '%s' "$encryption_key" | gh secret set AIO_COMMERCE_CONFIG_ENCRYPTION_KEY -R "$repo" -e "$env" >/dev/null
  echo "✔ $env: $(( ${#names[@]} + 1 )) secrets set"
done
unset encryption_key
