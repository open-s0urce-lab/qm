import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { test } from "node:test";
import { createNoopAdvisoryLock } from "../src/persistence/advisory-lock.ts";
import { createOpenSandbox } from "../src/sandbox/opensandbox.ts";
import { enabledSandboxBackends, sandboxSettings } from "../src/sandbox/sandbox-settings.ts";

const payload = Uint8Array.from([0, 255, 10, 128]);

async function read(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

test("OpenSandbox configuration selects the backend and requires an image", () => {
  const config = sandboxSettings({
    SANDBOX_BACKEND: "opensandbox",
    OPENSANDBOX_URL: "http://opensandbox.test",
    OPENSANDBOX_API_KEY: "test-key",
    OPENSANDBOX_IMAGE: "qm-tools:v1",
    OPENSANDBOX_NAMESPACE: "test",
    OPENSANDBOX_ALLOWED_EGRESS: "core.test, assets.test",
  });
  assert.equal(config.sandboxBackend, "opensandbox");
  assert.ok(enabledSandboxBackends(config).includes("opensandbox"));
  assert.deepEqual(config.openSandbox?.allowedEgress, ["core.test", "assets.test"]);
  assert.throws(
    () => createOpenSandbox({ ...config.openSandbox, image: undefined, advisoryLock: createNoopAdvisoryLock() }),
    /OPENSANDBOX_IMAGE/,
  );
});

test("OpenSandbox configuration routes enforced egress through the QM egress proxy unless exempt", () => {
  const env = {
    SANDBOX_BACKEND: "opensandbox",
    OPENSANDBOX_URL: "http://opensandbox.test",
    OPENSANDBOX_API_KEY: "test-key",
    OPENSANDBOX_IMAGE: "qm-tools:v1",
    OPENSANDBOX_ALLOWED_EGRESS: "core.test",
    EGRESS_PROXY_URL: "http://qm-egress-proxy.qm.svc:48080",
  };
  assert.equal(sandboxSettings(env).openSandbox?.egressProxyUrl, "http://qm-egress-proxy.qm.svc:48080");
  assert.equal(
    sandboxSettings({ ...env, EGRESS_PROXY_EXEMPT_BACKENDS: "opensandbox" }).openSandbox?.egressProxyUrl,
    undefined,
  );
});

test("OpenSandbox provisions, rediscovers, executes, transfers files and deletes across Core instances", async (t) => {
  const machines = new Map<
    string,
    { id: string; createdAt: string; status: { state: string }; metadata: Record<string, string> }
  >();
  const policies = new Map<string, { defaultAction?: string; egress: Array<{ action: string; target?: string }> }>();
  const commands: string[] = [];
  const policyOf = (name: string) =>
    policies.get([...machines.values()].find((record) => record.metadata["qm-computer"] === name)!.id);
  let nextId = 0;
  let uploaded = false;
  const failures: unknown[] = [];
  const server = createServer((req, res) => {
    void handle(req, res).catch((error) => {
      failures.push(error);
      reply(res, 500, { message: "fixture failed" });
    });
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    assert.deepEqual(failures, []);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const baseUrl = new URL(`http://127.0.0.1:${addr.port}`);

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const { pathname, searchParams } = new URL(req.url!, baseUrl);
    if (pathname.startsWith("/v1/")) {
      assert.equal(req.headers["open-sandbox-api-key"], "test-key");
      if (pathname === "/v1/sandboxes" && req.method === "POST") {
        const body = JSON.parse((await read(req)).toString());
        assert.equal(body.image.uri, "qm-tools:v1");
        assert.equal(body.secureAccess, true);
        const record = {
          id: `box-${++nextId}`,
          createdAt: new Date().toISOString(),
          status: { state: "Running" },
          metadata: body.metadata,
        };
        machines.set(record.id, record);
        policies.set(record.id, body.networkPolicy);
        return reply(res, 202, record);
      }
      if (pathname === "/v1/sandboxes") {
        const filter = new URLSearchParams(searchParams.get("metadata")!);
        const items = [...machines.values()].filter(({ metadata }) =>
          [...filter].every(([key, value]) => metadata[key] === value),
        );
        return reply(res, 200, { items });
      }
      const [, , , id, endpoint] = pathname.split("/");
      const record = machines.get(id!);
      if (!record) return reply(res, 404, { message: "missing sandbox" });
      if (endpoint === "endpoints") {
        return reply(res, 200, { endpoint: baseUrl.host, headers: { "x-sandbox-route": record.id } });
      }
      if (req.method === "DELETE") {
        machines.delete(record.id);
        res.writeHead(204).end();
        return;
      }
      return reply(res, 200, record);
    }
    assert.ok(machines.has(String(req.headers["x-sandbox-route"])));
    assert.equal(req.headers["open-sandbox-api-key"], undefined);
    if (pathname === "/ping") {
      res.writeHead(200).end();
      return;
    }
    if (pathname === "/policy") {
      const policy = policies.get(String(req.headers["x-sandbox-route"]))!;
      if (req.method === "GET") return reply(res, 200, { policy });
      const body = JSON.parse((await read(req)).toString());
      if (req.method === "PATCH") policy.egress = body as typeof policy.egress;
      if (req.method === "DELETE")
        policy.egress = policy.egress.filter((rule) => !(body as string[]).includes(rule.target ?? ""));
      res.writeHead(204).end();
      return;
    }
    if (pathname === "/command") {
      const body = JSON.parse((await read(req)).toString());
      assert.equal(body.argv[0], "/bin/bash");
      const script = body.argv[2];
      commands.push(script);
      let events: unknown[] = [{ type: "execution_complete", execution_time: 1 }];
      if (script.includes("exit 17")) {
        events = [
          { type: "stdout", text: "first\n" },
          { type: "stdout", text: "second" },
          { type: "stderr", text: "failed\n" },
          { type: "error", error: { ename: "CommandExecError", evalue: "exit status 17", exit_code: 17 } },
        ];
      }
      if (script.includes("simulate-timeout")) {
        events = [{ type: "error", error: { ename: "CommandTimeout", evalue: "command timed out" } }];
      }
      if (script.includes("simulate-disconnect")) events = [{ type: "stdout", text: "partial output" }];
      res
        .writeHead(200, { "content-type": "text/event-stream" })
        .end(events.map((event) => JSON.stringify(event) + "\n").join(""));
      return;
    }
    if (pathname === "/files/upload") {
      const form = await new Response(new Uint8Array(await read(req)), {
        headers: { "content-type": String(req.headers["content-type"]) },
      }).formData();
      const metadata = form.get("metadata") as Blob;
      assert.equal(JSON.parse(await metadata.text()).path, "/root/workspace/dir/data");
      assert.deepEqual(new Uint8Array(await (form.get("file") as Blob).arrayBuffer()), payload);
      uploaded = true;
      return reply(res, 200, {});
    }
    if (pathname === "/files/download") {
      if (!uploaded || searchParams.get("path") !== "/root/workspace/dir/data") {
        return reply(res, 404, { message: "missing file" });
      }
      res.writeHead(200, { "content-type": "application/octet-stream" }).end(payload);
      return;
    }
    assert.fail(`unexpected API request ${req.method} ${pathname}`);
  }

  const opts = {
    url: baseUrl.origin,
    apiKey: "test-key",
    image: "qm-tools:v1",
    allowedEgress: ["core.test"],
    advisoryLock: createNoopAdvisoryLock(),
  };
  const first = createOpenSandbox(opts);
  const resident = await first.provision("user:owner");
  assert.equal(resident.coldStart, true);
  assert.deepEqual(policyOf(resident.id), {
    defaultAction: "deny",
    egress: [{ action: "allow", target: "core.test" }],
  });
  await first.teardown(resident);
  assert.equal(machines.size, 1);

  const restarted = createOpenSandbox(opts);
  const reattached = await restarted.provision("user:owner");
  assert.equal(reattached.id, resident.id);
  assert.equal(reattached.coldStart, false);
  assert.equal(nextId, 1);
  assert.deepEqual(await restarted.run(reattached, "exit 17"), {
    code: 17,
    stdout: "first\nsecond",
    stderr: "failed\n",
    timedOut: false,
  });
  const timeout = await restarted.run(reattached, "simulate-timeout", { timeoutMs: 50 });
  assert.equal(timeout.timedOut, true);
  assert.equal(timeout.code, 124);
  await assert.rejects(restarted.run(reattached, "simulate-disconnect"), /without a terminal event/);
  assert.equal(await restarted.readFile(reattached, "dir/data"), null);
  await restarted.writeFileBytes(reattached, "dir/data", payload);
  assert.deepEqual(await restarted.readFileBytes(reattached, "dir/data"), payload);

  const scratch = await restarted.provision("user:owner", { scratch: { key: "turn" } });
  assert.notEqual(scratch.id, resident.id);
  await restarted.teardown(scratch);
  assert.equal(machines.size, 1);

  const proxied = createOpenSandbox({ ...opts, egressProxyUrl: "http://qm-egress-proxy.qm.svc:48080" });
  assert.equal(proxied.profile.egressEnforcement, "domain");
  const attached = await proxied.provision("user:owner", { egressToken: "egress-token" });
  assert.equal(attached.coldStart, false);
  assert.deepEqual(policyOf(attached.id), {
    defaultAction: "deny",
    egress: [{ action: "allow", target: "qm-egress-proxy.qm.svc" }],
  });
  commands.length = 0;
  await proxied.run(attached, "echo hi");
  assert.ok(commands.some((script) => script.includes("x:egress-token@qm-egress-proxy.qm.svc:48080")));
  const fresh = await proxied.provision("org:fresh", { egressToken: "egress-token" });
  assert.equal(fresh.coldStart, true);
  assert.deepEqual(policyOf(fresh.id), {
    defaultAction: "deny",
    egress: [{ action: "allow", target: "qm-egress-proxy.qm.svc" }],
  });
  await proxied.destroyScope!("org:fresh");
  await restarted.destroyScope!("user:owner");
  await restarted.destroyScope!("user:owner");
  assert.equal(machines.size, 0);
});
