// Run by tests/unit/network-guard.test.ts: a connection tried outside every test
// has to fail the file.
import net from "node:net";
import { afterAll, it } from "vitest";

afterAll(async () => {
  const socket = net.connect({ host: "192.0.2.8", port: 80 });
  socket.setTimeout(2000, () => socket.destroy());
  await new Promise((done) => socket.once("close", done).once("error", () => {}));
});

it("passes itself", () => {});
