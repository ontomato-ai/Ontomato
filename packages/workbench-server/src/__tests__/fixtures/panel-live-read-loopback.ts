import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express, { type RequestHandler } from "express";

export async function openPanelLiveReadLoopback(upstream: RequestHandler) {
  const { createProductPanelReadRouter } = await import("../../api/routes/product-panel-data");
  const app = express();
  app.use(express.json());
  app.use("/java", upstream);
  app.use("/api", createProductPanelReadRouter((_req, _res, next) => next()));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    close() {
      server.closeAllConnections();
      return new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}
