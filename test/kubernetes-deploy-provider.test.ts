import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { withTenant } from "../src/tenants/context.ts";
import { deploySettings } from "../src/deploy/deploy-settings.ts";
import { createKubernetesDeployProvider } from "../src/deploy/kubernetes-deploy-provider.ts";
import { deployment, ID, localSnapshot, version } from "./support/aws-deploy-fakes.ts";

const config = { namespace: "qm-apps", image: "node@sha256:" + "a".repeat(64) };

test("Kubernetes needs a namespace and immutable image independently of sandbox selection", () => {
  const env = { DEPLOY_PROVIDER: "kubernetes", SANDBOX_BACKEND: "opensandbox" };
  assert.throws(() => deploySettings(env, undefined), /NAMESPACE/);
  const namespaced = { ...env, KUBERNETES_DEPLOY_NAMESPACE: config.namespace };
  assert.throws(() => deploySettings({ ...namespaced, KUBERNETES_DEPLOY_IMAGE: "node:24" }, undefined), /IMAGE/);
  assert.deepEqual(
    deploySettings({ ...namespaced, KUBERNETES_DEPLOY_IMAGE: config.image }, undefined).kubernetesDeploy,
    config,
  );
});

test("a rejected candidate deletes only its own service and cannot cross tenants", async () => {
  const d = deployment(ID);
  const v = version(localSnapshot("assets/main.js", "ok"));
  const deleted: string[] = [];
  const created: string[] = [];
  const provider = createKubernetesDeployProvider(config, async (path, method, body) => {
    if (method === "DELETE") {
      deleted.push(path);
      return null;
    }
    if (path === "secrets") throw new Error("quota exceeded");
    const { metadata } = body as { metadata: { name: string; labels: Record<string, string> } };
    created.push(metadata.name);
    return { metadata: { ...metadata, uid: randomUUID(), creationTimestamp: new Date().toISOString() } };
  });
  await withTenant(randomUUID(), () => assert.rejects(provider.apply(d, v), /quota exceeded/));
  assert.equal(created.length, 1);
  assert.deepEqual(deleted, ["services/" + created[0]]);
  d.endpoint = { host: created[0] + ".qm-apps.svc", port: 8080 };
  await withTenant(randomUUID(), () => assert.rejects(provider.resolveEndpoint!(d, v), /Invalid Kubernetes/));
});
