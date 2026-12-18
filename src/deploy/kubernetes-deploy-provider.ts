import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { Agent, request } from "undici";
import { currentTenant } from "../tenants/context.ts";
import { sleep } from "../util/async.ts";
import { swallow } from "../util/errors.ts";
import { createSecretValueMasker } from "../security/secret-masking.ts";
import { redactSecrets } from "../../plugins/chassis/src/redact-secrets.ts";
import { normalizeRelPath, readTree } from "./deploy-fs.ts";
import type { DeployProvider } from "./deploy-provider.ts";
import type { Deployment } from "./deploy-store.ts";

interface Resource {
  metadata: { name: string; uid: string; creationTimestamp: string; labels: Record<string, string> };
  log?: string;
  items?: Resource[];
  status?: {
    readyReplicas?: number;
    containerStatuses?: { state: { waiting?: { reason?: string }; terminated?: { exitCode: number } } }[];
  };
}

const account = "/var/run/secrets/kubernetes.io/serviceaccount";
const maxAppBytes = 512 * 1024;

function clusterApi(namespace: string) {
  const dispatcher = new Agent({ connect: { ca: readFileSync(account + "/ca.crt") } });
  return async (path: string, method: "GET" | "POST" | "DELETE" = "GET", body?: unknown): Promise<Resource | null> => {
    const group = path.startsWith("deployments") ? "apis/apps/v1" : "api/v1";
    const token = await readFile(account + "/token", "utf8");
    const res = await request(`https://kubernetes.default.svc/${group}/namespaces/${namespace}/${path}`, {
      method,
      dispatcher,
      signal: AbortSignal.timeout(10000),
      headers: { authorization: "Bearer " + token.trim(), "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.body.text();
    if (res.statusCode === 404 && method !== "POST") return null;
    if (res.statusCode >= 300) {
      let detail = res.statusCode === 403 ? "access denied" : "request rejected";
      if (text.includes("exceeded quota")) detail = "quota exceeded";
      throw new Error(`Kubernetes ${method} ${path.split("?")[0]}: ${res.statusCode} ${detail}`);
    }
    return path.includes("/log?")
      ? { metadata: { name: path, uid: "", creationTimestamp: "", labels: {} }, log: text }
      : JSON.parse(text);
  };
}

export function createKubernetesDeployProvider(
  { namespace, image }: { namespace: string; image: string },
  api = clusterApi(namespace),
): DeployProvider {
  const key = (d: Deployment) =>
    createHash("sha256")
      .update(currentTenant() + "\0" + d.id)
      .digest("hex")
      .slice(0, 24);
  const host = (name: string) => name + "." + namespace + ".svc";
  function active(d: Deployment) {
    const name = d.endpoint?.host.split(".")[0] ?? "";
    if (
      !name.startsWith("qm-" + key(d) + "-") ||
      !/^qm-[a-f0-9]{24}-[a-f0-9]{16}$/.test(name) ||
      host(name) !== d.endpoint?.host ||
      d.endpoint.port !== 8080
    )
      throw new Error("Invalid Kubernetes application endpoint");
    return name;
  }
  const pods = async (name: string) => (await api("pods?labelSelector=qm-revision%3D" + name))?.items ?? [];
  const remove = async (service: Resource) => {
    await api("services/" + service.metadata.name, "DELETE", {
      preconditions: { uid: service.metadata.uid },
      propagationPolicy: "Background",
    });
  };
  async function cleanup(d: Deployment, all: boolean) {
    const services = await api("services?labelSelector=qm-app%3D" + key(d));
    for (const s of services?.items ?? []) {
      if (s.metadata.labels["qm-app"] !== key(d)) continue;
      if (
        !all &&
        (host(s.metadata.name) === d.endpoint?.host || Date.now() - Date.parse(s.metadata.creationTimestamp) < 60000)
      )
        continue;
      await remove(s);
    }
  }
  return {
    profile: { managedScaleToZero: false, wakeOnAccess: true, maxAppBytes },
    destroy: (d) => cleanup(d, true),
    prune: (d) => cleanup(d, false),
    async apply(d, v) {
      if (v.homeDir) throw new Error("Kubernetes apps do not support home files");
      const files = await readTree(v.snapshotDir);
      if (!files.length || files.length > 1024 || files.reduce((n, f) => n + f.data.length, 0) > maxAppBytes)
        throw new Error("Expected 1–1024 files up to 512 KiB total");
      const name = "qm-" + key(d) + "-" + randomUUID().replaceAll("-", "").slice(0, 16);
      const labels = { "qm-app": key(d), "qm-revision": name };
      const selector = { "qm-revision": name };
      const data: Record<string, string> = {};
      const items = files.map((f, i) => {
        const path = normalizeRelPath(f.path);
        if (path !== f.path || path.startsWith("..") || Buffer.byteLength(path) > 512)
          throw new Error("Unsupported application path");
        data["f" + i] = Buffer.from(f.data).toString("base64");
        return { key: "f" + i, path };
      });
      const env = Object.entries(v.env ?? {})
        .filter(([k]) => k !== "PORT")
        .map(([k, value], i) => {
          if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(k)) throw new Error("Invalid application environment variable");
          data["e" + i] = Buffer.from(value).toString("base64");
          return { name: k, valueFrom: { secretKeyRef: { name, key: "e" + i } } };
        });
      if (Buffer.byteLength(JSON.stringify(data)) > 1024 * 1024)
        throw new Error("Application files and environment exceed Secret budget");
      const service = await api("services", "POST", {
        apiVersion: "v1",
        kind: "Service",
        metadata: { name, labels },
        spec: { selector, ports: [{ port: 8080 }] },
      });
      if (!service) throw new Error("Missing Kubernetes Service");
      const metadata = {
        name,
        labels,
        ownerReferences: [{ apiVersion: "v1", kind: "Service", name, uid: service.metadata.uid }],
      };
      try {
        await api("secrets", "POST", { apiVersion: "v1", kind: "Secret", metadata, immutable: true, data });
        await api("deployments", "POST", {
          apiVersion: "apps/v1",
          kind: "Deployment",
          metadata,
          spec: {
            replicas: 1,
            selector: { matchLabels: selector },
            template: {
              metadata: { labels },
              spec: {
                automountServiceAccountToken: false,
                enableServiceLinks: false,
                securityContext: {
                  runAsNonRoot: true,
                  runAsUser: 1000,
                  runAsGroup: 1000,
                  seccompProfile: { type: "RuntimeDefault" },
                },
                containers: [
                  {
                    name: "app",
                    image,
                    workingDir: "/app",
                    command: ["/bin/sh", "-c", v.entrypoint.replaceAll("$", "$$$$")],
                    env: [...env, { name: "PORT", value: "8080" }],
                    securityContext: {
                      allowPrivilegeEscalation: false,
                      readOnlyRootFilesystem: true,
                      capabilities: { drop: ["ALL"] },
                    },
                    resources: {
                      requests: { cpu: "20m", memory: "32Mi" },
                      limits: { cpu: "1", memory: "512Mi", "ephemeral-storage": "128Mi" },
                    },
                    readinessProbe: { tcpSocket: { port: 8080 }, periodSeconds: 2 },
                    volumeMounts: [
                      { name: "source", mountPath: "/app", readOnly: true },
                      { name: "tmp", mountPath: "/tmp" },
                    ],
                  },
                ],
                volumes: [
                  { name: "source", secret: { secretName: name, items } },
                  { name: "tmp", emptyDir: { sizeLimit: "64Mi" } },
                ],
              },
            },
          },
        });
        const endpoint = { host: host(name), port: 8080 };
        const deadline = Date.now() + 90000;
        while (Date.now() < deadline) {
          await sleep(1500);
          const dep = await api("deployments/" + name);
          if (!dep) throw new Error("Deployment disappeared");
          if (!dep.status?.readyReplicas) {
            const state = (await pods(name))[0]?.status?.containerStatuses?.[0]?.state;
            if (state?.terminated || state?.waiting?.reason === "CrashLoopBackOff")
              throw new Error("Application command exited before readiness");
            if (["ImagePullBackOff", "ErrImagePull"].includes(state?.waiting?.reason ?? ""))
              throw new Error("Cannot pull application image");
            continue;
          }
          const response = await fetch("http://" + endpoint.host + ":8080/", {
            redirect: "manual",
            signal: AbortSignal.timeout(3000),
          }).catch(() => null);
          await response?.body?.cancel();
          if (response && response.status < 400) return endpoint;
        }
        throw new Error("Application readiness timeout: expected HTTP 2xx/3xx on port 8080");
      } catch (error) {
        await remove(service).catch((e) => swallow("Kubernetes candidate cleanup", e));
        throw error;
      }
    },
    async resolveEndpoint(d) {
      const name = active(d);
      const [svc, dep] = await Promise.all([api("services/" + name), api("deployments/" + name)]);
      if (!svc || !dep) return null;
      if ([svc, dep].some((r) => r.metadata.labels["qm-app"] !== key(d))) throw new Error("Application owner mismatch");
      return { host: host(name), port: 8080 };
    },
    async logs(d, { tailLines }) {
      const pod = (await pods(active(d)))[0];
      if (!pod) return null;
      const lines = Math.max(1, Math.min(2000, Math.floor(tailLines)));
      const logs = await api("pods/" + pod.metadata.name + "/log?container=app&limitBytes=65536&tailLines=" + lines);
      return logs
        ? redactSecrets(
            createSecretValueMasker(d.versions.find((v) => v.version === d.appliedVersion)?.env)(logs.log ?? ""),
          )
        : null;
    },
  };
}
