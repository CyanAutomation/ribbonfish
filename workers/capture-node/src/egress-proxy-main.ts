import { createRestrictedConnectProxy } from "./egress-proxy.ts";
import { parseHostList } from "./config.ts";

const allowedHosts = parseHostList(process.env.CAPTURE_EGRESS_ALLOWED_HOSTS ?? "");
const port = Number(process.env.CAPTURE_EGRESS_PORT ?? "3128");
if (!allowedHosts.length || !Number.isInteger(port) || port < 1024 || port > 65535) {
  process.stderr.write(JSON.stringify({ event: "capture_egress_configuration_invalid" }) + "\n");
  process.exitCode = 1;
} else {
  const server = createRestrictedConnectProxy({ allowedHosts });
  server.listen(port, "0.0.0.0", () => {
    process.stdout.write(JSON.stringify({ event: "capture_egress_ready", port }) + "\n");
  });
}
