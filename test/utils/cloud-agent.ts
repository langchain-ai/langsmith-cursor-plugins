import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface FakeCloudAgent {
  socketPath: string;
  metadata: Record<string, string | undefined>;
  close: () => Promise<void>;
}

export async function fakeCloudAgent(
  metadata: Record<string, string | undefined>,
): Promise<FakeCloudAgent> {
  const socketPath = join(mkdtempSync(join(tmpdir(), "ca-")), "api.sock");
  const agent: FakeCloudAgent = {
    socketPath,
    metadata,
    close: async () => {},
  };
  const server: Server = createServer((req, res) => {
    const value = agent.metadata[req.url?.replace("/v1/meta-data/", "") ?? ""];
    res.writeHead(value === undefined ? 404 : 200).end(value ?? "");
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  agent.close = () => new Promise((resolve) => server.close(() => resolve()));
  return agent;
}
