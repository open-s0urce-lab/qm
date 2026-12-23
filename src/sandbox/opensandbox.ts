import { createHash, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { posix } from "node:path";
import {
  ConnectionConfig,
  Sandbox as OpenSandbox,
  SandboxApiException,
  SandboxManager,
  type NetworkPolicy,
  type NetworkRule,
} from "@alibaba-group/opensandbox";
import type { AdvisoryLock } from "../persistence/advisory-lock.ts";
import type { CredentialPathSpec } from "../credentials/resident-paths.ts";
import { ephemeralCredLinkPaths } from "../credentials/resident-paths.ts";
import { shq } from "../util/shell.ts";
import { withConnectorSdk, type ConnectorSdkBundle } from "./connector-sdk.ts";
import { createExecFileOps, createExecExport, createBackendBlobStaging } from "./exec-file-ops.ts";
import { createExecProcessSessions } from "./exec-process-session.ts";
import { createExecSandboxBase } from "./exec-sandbox-base.ts";
import { createLayerToolInstaller } from "./layer-tool-install.ts";
import type { LayerInstallFile } from "../deployment/load-layer.ts";
import type { BlobTransferStore } from "../persistence/blob-transfer.ts";
import type { ExecResult, Sandbox } from "./sandbox.ts";

const BACKEND = "opensandbox";
const HOME = "/root";
const METADATA_KEY = "qm-computer";
const SCRATCH_TTL_SEC = 24 * 60 * 60;
const PROVISION_TIMEOUT_SEC = 300;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export interface OpenSandboxOptions {
  url?: string;
  apiKey?: string;
  image?: string;
  namespace?: string;
  allowedEgress?: string[];
  egressProxyUrl?: string;
  defaultTimeoutSec?: number;
  advisoryLock: AdvisoryLock;
  credentialPaths?: CredentialPathSpec[];
  connectorSdk?: () => Promise<ConnectorSdkBundle>;
  layerToolFiles?: () => readonly LayerInstallFile[];
  extraTools?: string[];
  blobTransfer?: BlobTransferStore;
  signingSecret?: string;
  capabilitySecret?: string;
  apiBaseUrl?: string;
  onError?: (event: { category: string; code: string; message: string; scopeLabel?: string }) => void;
}

function missing(error: unknown): boolean {
  return error instanceof SandboxApiException && error.statusCode === 404;
}

function egressProxyRule(egressProxyUrl: string): NetworkRule {
  const url = new URL(egressProxyUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`opensandbox egress proxy ${egressProxyUrl}: EGRESS_PROXY_URL must be an http or https URL`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) {
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    return { action: "allow", target: host, ports: [port] };
  }
  return { action: "allow", target: host };
}

export function createOpenSandbox(opts: OpenSandboxOptions): Sandbox {
  const { url, apiKey, image, namespace = "qm" } = opts;
  if (!url || !apiKey || !image) {
    throw new Error("SANDBOX_BACKEND=opensandbox requires OPENSANDBOX_URL, OPENSANDBOX_API_KEY and OPENSANDBOX_IMAGE");
  }
  const parsedUrl = new URL(url);
  if (
    !["http:", "https:"].includes(parsedUrl.protocol) ||
    parsedUrl.username ||
    parsedUrl.password ||
    parsedUrl.search ||
    parsedUrl.hash
  ) {
    throw new Error("OPENSANDBOX_URL must be an HTTP(S) base URL without credentials, query or fragment");
  }

  const connectionConfig = new ConnectionConfig({ domain: url, apiKey });
  const provisionConnection = new ConnectionConfig({
    domain: url,
    apiKey,
    requestTimeoutSeconds: PROVISION_TIMEOUT_SEC,
  });
  const manager = SandboxManager.create({ connectionConfig });
  const defaultTimeoutSec = opts.defaultTimeoutSec ?? 600;
  const credentialPaths = opts.credentialPaths ?? [];
  const scratchInstance = randomUUID();
  const nameFor = (scope: string, scratch = false) =>
    createHash("sha256")
      .update(JSON.stringify([namespace, scratch ? scratchInstance : null, scope]))
      .digest("hex")
      .slice(0, 63);
  const locked = <T>(name: string, action: () => Promise<T>) =>
    opts.advisoryLock.withLock(`opensandbox:${name}`, action);
  const proxyRule = opts.egressProxyUrl ? egressProxyRule(opts.egressProxyUrl) : undefined;
  const networkPolicy: NetworkPolicy = {
    defaultAction: "deny",
    egress: proxyRule
      ? [proxyRule]
      : (opts.allowedEgress ?? []).map((target): NetworkRule => ({ action: "allow", target })),
  };

  async function find(name: string) {
    const { items } = await manager.listSandboxInfos({ metadata: { [METADATA_KEY]: name }, pageSize: 2 });
    const owned = items.filter((item) => item.metadata?.[METADATA_KEY] === name);
    if (owned.length > 1) throw new Error(`OpenSandbox returned multiple instances for QM computer ${name}`);
    return owned[0];
  }

  async function remove(name: string): Promise<void> {
    const sandbox = await find(name);
    if (!sandbox) return;
    try {
      await manager.killSandbox(sandbox.id);
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }

  async function connect(id: string, skipHealthCheck: boolean) {
    return OpenSandbox.connect({ sandboxId: id, connectionConfig, skipHealthCheck, readyTimeoutSeconds: 180 });
  }

  async function enforceProxyPolicy(id: string, sandbox: OpenSandbox): Promise<void> {
    if (!proxyRule) return;
    const policy = await sandbox.getEgressPolicy();
    if (policy.defaultAction === "allow")
      throw new Error(
        `OpenSandbox computer ${id} allows egress by default; recreate it before enabling the egress proxy`,
      );
    const stale = new Set<string>();
    for (const rule of policy.egress ?? []) stale.add(typeof rule.target === "string" ? rule.target : "");
    if (stale.size) await sandbox.deleteEgressRules([...stale]);
    await sandbox.patchEgressRules([proxyRule]);
  }

  async function ensure(name: string, scratch: boolean, onStatus?: (text: string) => void) {
    return locked(name, async () => {
      const existing = await find(name);
      if (existing && !scratch) {
        try {
          const sandbox = await connect(existing.id, false);
          await enforceProxyPolicy(existing.id, sandbox);
          await sandbox.close();
          return { coldStart: false };
        } catch (error) {
          if (!missing(error)) throw error;
        }
      }
      if (existing && scratch) await remove(name);
      onStatus?.("Preparing the OpenSandbox computer…");
      const sandbox = await OpenSandbox.create({
        connectionConfig: provisionConnection,
        image,
        resource: { cpu: "2", memory: "4Gi" },
        env: { HOME },
        entrypoint: ["sleep", "infinity"],
        metadata: { [METADATA_KEY]: name },
        networkPolicy,
        secureAccess: true,
        timeoutSeconds: scratch ? SCRATCH_TTL_SEC : null,
        readyTimeoutSeconds: 180,
      });
      await sandbox.close();
      return { coldStart: true };
    });
  }

  async function withSandbox<T>(name: string, action: (sandbox: OpenSandbox) => Promise<T>): Promise<T> {
    const info = await find(name);
    if (!info) throw new Error(`OpenSandbox computer ${name} no longer exists`);
    const sandbox = await connect(info.id, true);
    try {
      return await action(sandbox);
    } finally {
      await sandbox.close();
    }
  }

  async function exec(name: string, script: string, timeoutSec: number): Promise<ExecResult> {
    return withSandbox(name, async (sandbox) => {
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let remaining = MAX_OUTPUT_BYTES;
      let truncated = false;
      const append = (target: Buffer[], value: string) => {
        const bytes = Buffer.from(value);
        if (bytes.length > remaining) truncated = true;
        const chunk = bytes.subarray(0, remaining);
        if (chunk.length) target.push(chunk);
        remaining -= chunk.length;
      };
      const result = await sandbox.commands.run(
        ["/bin/bash", "-c", script],
        { timeoutSeconds: timeoutSec },
        {
          skipAccumulation: true,
          onStdout: ({ text }) => append(stdout, text),
          onStderr: ({ text }) => append(stderr, text),
        },
        AbortSignal.timeout((timeoutSec + 30) * 1000),
      );
      const error = result.error;
      const timedOut = error?.name === "CommandTimeout";
      return {
        code: timedOut ? 124 : (result.exitCode ?? 1),
        timedOut,
        stdout: Buffer.concat(stdout).toString(),
        stderr:
          Buffer.concat(stderr).toString() +
          (error && !stderr.length ? error.value : "") +
          (truncated ? "\nOutput truncated." : ""),
      };
    });
  }

  async function writeAbsBytes(name: string, path: string, data: Uint8Array): Promise<void> {
    const prep = await exec(name, `mkdir -p -- ${shq(posix.dirname(path))}`, 30);
    if (prep.code !== 0) throw new Error(`OpenSandbox could not create the parent directory: ${prep.stderr}`);
    await withSandbox(name, (sandbox) => sandbox.files.writeFiles([{ path, data }]));
  }

  async function readAbsBytes(name: string, path: string): Promise<Uint8Array | null> {
    return withSandbox(name, async (sandbox) => {
      try {
        return await sandbox.files.readBytes(path);
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    });
  }

  const base = createExecSandboxBase({
    label: BACKEND,
    prefix: "qm",
    instanceName: async (scope, scratch) => nameFor(scope, scratch),
    homeDir: HOME,
    defaultTimeoutSec,
    credentialPaths,
    egressProxyUrl: opts.egressProxyUrl,
    exec,
    writeAbsBytes,
    readAbsBytes,
    ensureResident: (name, onStatus) => ensure(name, false, onStatus),
    isProvisioned: () => false,
    async recreateScratch(name) {
      await ensure(name, true);
    },
    deleteInstance: (name) => locked(name, () => remove(name)),
    deleteFailureCode: "opensandbox_delete_failed",
    onError: opts.onError,
    installLayerTools: withConnectorSdk(
      HOME,
      createLayerToolInstaller(opts.layerToolFiles ?? (() => [])),
      opts.connectorSdk,
    ),
    combineLayerToolPrep: true,
  });

  return {
    profile: {
      backend: BACKEND,
      writablePersistence: "resident_disk",
      processSessions: true,
      egressEnforcement: opts.egressProxyUrl ? "domain" : "none",
      spec: { os: "Linux", cpus: 2, memoryMb: 4096, homeDir: HOME, workdir: base.workspaceDir, tools: opts.extraTools },
    },
    provision: base.provision,
    run: base.run,
    teardown: base.teardown,
    readFile: base.readFile,
    readFileBytes: base.readFileBytes,
    writeFile: base.writeFile,
    writeFileBytes: base.writeFileBytes,
    destroyScope: (scope) => locked(nameFor(scope), () => remove(nameFor(scope))),
    ...createExecFileOps({ label: BACKEND, exec, writeInline: writeAbsBytes, combineRemoveAndList: true }),
    ...createExecProcessSessions({
      run: (handle, command, options) =>
        exec(handle.id, command, options?.timeoutMs ? Math.ceil(options.timeoutMs / 1000) : defaultTimeoutSec),
    }),
    ...createBackendBlobStaging(BACKEND, exec, opts),
    exportFiles: createExecExport({
      label: BACKEND,
      exec,
      readAbsBytes,
      defaultHomeDir: HOME,
      ephemeralCredentialPrefixes: ephemeralCredLinkPaths(credentialPaths).map(({ rel }) => rel),
    }).exportFiles,
  };
}
