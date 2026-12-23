# QM on Home Lab

Use release and namespace `qm` with the repository's [Helm chart](../../helm/README.md). The profile uses `https://qm.ai-tax.ru`, Keycloak realm `dev`, Longhorn and the internal OpenSandbox 1.3.0 service. The Home Lab entrypoints application owns the Higress route and TLS certificate. Route to `qm-core.qm.svc:8000` and add `qm.ai-tax.ru` to the gateway's split DNS.

## Images and database

Build Core from `deploy/core/Dockerfile` and sandbox-base from `fly/Dockerfile` at the same revision. OpenSandbox injects execd. Build the sandbox with `INSTALL_BROWSER_ENGINE=1` if the deployment uses the browser skill. Publish both images using the GitHub Actions Branch images workflow. A push to a new `v*-ai-lab*` tag starts the workflow on GitHub-hosted runners. The packages are `ghcr.io/open-s0urce-lab/qm/core`, `ghcr.io/open-s0urce-lab/qm/sandbox-base` and `ghcr.io/open-s0urce-lab/qm/egress-proxy`. Verify anonymous pulls for all packages and pin their digests in the GitOps values.

Sync the [PostgreSQL manifests](postgres) into namespace `qm` before Core. They create a single PostgreSQL 16 instance with pgvector and a 10 GiB Longhorn claim. Create Secret `qm-postgres` with key `password` before syncing. Construct `DATABASE_URL` with database and user `qm`, the URL-encoded password and host `qm-postgres.qm.svc:5432`. QM applies its existing schema on first boot. Configure backups in Home Lab. PostgreSQL applies the password environment variable only when it initializes an empty volume. Rotate the database role password and both Secret references together.

## Egress proxy

Enable `services.egress-proxy` (port 48080, Service `qm-egress-proxy.qm.svc`) and set `EGRESS_PROXY_URL: http://qm-egress-proxy.qm.svc:48080` on Core. Core then creates OpenSandbox computers with the proxy as their only allowed egress target and passes `HTTPS_PROXY` with a per-turn capability token; `OPENSANDBOX_ALLOWED_EGRESS` is ignored. Existing computers have their network policy replaced with the proxy rule on the next provision. The proxy enforces QM's egress policy: `allowedHosts` and `deniedHosts` from Admin → egress, with metadata and private addresses always denied. An empty policy allows every public host. The chart sets `CORE_API_URL` for the audit relay; `CAPABILITY_SECRET` and `CORE_SIGNING_SECRET` come from `qm-runtime` and must be set. `NET_ADMIN` is optional and only installs the metadata firewall.

## Core secrets and sign-in

Create Secret `qm-runtime` in namespace `qm` using the Home Lab secrets workflow. Supply `DATABASE_URL`, `CORE_SIGNING_SECRET`, `CAPABILITY_SECRET`, `CONNECTOR_SECRET_KEY`, `PORTAL_IDENTITY_SECRET`, `SKILL_SIGNING_SECRET`, `PORTAL_SESSION_SECRET`, `ADMIN_GRANTS`, `OIDC_ALLOWED_EMAILS`, `OIDC_CLIENT_SECRET` and `OPENSANDBOX_API_KEY`. Use actual approved identities for the allowlist and an `<email>:org_admin` grant for the initial administrator. Source the lifecycle key from `opensandbox-system/opensandbox-api-key`, key `api-key`.

Create Keycloak client `qm` in realm `dev` with client authentication and standard flow enabled. Set its exact redirect URI to `https://qm.ai-tax.ru/auth/callback` and provide the client secret to Core. The profile disables QM's built-in sign-in broker. The OIDC settings point directly to Keycloak.

## Local model

After signing in as the initial admin, register a custom provider with ID `gpustack`, protocol `openai`, base URL `http://gpustack-server-cluster-ip.gpustack.svc:30080/v1` and model ID `Qwen4-35B-A3B`. Save the GPUStack credential through QM's provider settings and select `custom/gpustack/Qwen4-35B-A3B` as the default turn model. Choose an inference-scoped credential if available. Hermes verified tool calling with this model and endpoint. The allowlist in the Helm profile permits the connection from Core. Sandbox traffic does not need direct access to GPUStack for ordinary turns.

## Render and sync

This operator overlay shows where to put the actual image digests.

```yaml
services:
  core:
    imageRef: ghcr.io/open-s0urce-lab/qm/core@sha256:<core-digest>
    env:
      OPENSANDBOX_IMAGE: ghcr.io/open-s0urce-lab/qm/sandbox-base@sha256:<sandbox-digest>
```

```sh
kubectl kustomize deploy/layers/home-lab/postgres
helm lint deploy/helm -f deploy/layers/home-lab/values.yaml -f /path/to/image-values.yaml
helm template qm deploy/helm -n qm -f deploy/layers/home-lab/values.yaml -f /path/to/image-values.yaml
```

The profile allows sandbox egress to `qm.ai-tax.ru` for QM's agent API and blob staging. Add other destinations only for tools that need them. Keep the OpenSandbox lifecycle service and gateway internal.

## Adapter configuration

| Setting                      | Behavior                                                                                                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SANDBOX_BACKEND`            | Set to `opensandbox`. Requires a single-tenant QM deployment.                                                                                                 |
| `OPENSANDBOX_URL`            | Required HTTP(S) lifecycle base URL. The SDK appends `/v1`.                                                                                                   |
| `OPENSANDBOX_API_KEY`        | Required lifecycle API key. Core reads it from its environment.                                                                                               |
| `OPENSANDBOX_IMAGE`          | Required image reference for newly created computers. Existing resident computers keep their image until recreated.                                           |
| `OPENSANDBOX_NAMESPACE`      | Logical deployment identifier used in OpenSandbox metadata. Defaults to `qm`. Keep it unique per deployment and stable across rollouts.                       |
| `OPENSANDBOX_ALLOWED_EGRESS` | Comma-separated OpenSandbox egress targets. Defaults to an empty list. New sandboxes deny unmatched outbound traffic. Ignored when `EGRESS_PROXY_URL` is set. |
| `EGRESS_PROXY_URL`           | Forces OpenSandbox computers through the QM egress proxy: only the proxy host is allowed and commands carry `HTTPS_PROXY` with the turn capability token.     |
| `SANDBOX_TIMEOUT_SEC`        | Default command timeout. Defaults to 600 seconds for this backend.                                                                                            |

The adapter requests 2 CPUs and 4 GiB of memory per computer. The resident computer has no expiration timer. The adapter finds it by its OpenSandbox metadata after a Core restart. Temporary computers expire after 24 hours and normal teardown deletes them immediately. The sandbox filesystem lives in the pod. Keep lasting data in QM's persisted artifact storage. QM's app publishing and sandbox home snapshots are outside this adapter.

For acceptance, sign in through Keycloak, run a command with the agent, write and read a workspace file, restart Core and read the file again, then retire the computer and confirm its OpenSandbox instance is gone.
