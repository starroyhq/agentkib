import type { ControlDeliveryTransport } from "@agentkib/backend/control-delivery-trace";
import type { ClientRequest, IncomingHttpHeaders } from "node:http";
import type { Socket } from "node:net";

export function forwardedHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const result: IncomingHttpHeaders = { ...headers, "x-forwarded-proto": "https" };
  delete result.forwarded;
  delete result["x-forwarded-host"];
  delete result["x-forwarded-for"];
  return result;
}

const upstreams = new Map<number, { targetPort: number; transport: ControlDeliveryTransport }>();

/** Match the two ends of this process's loopback socket without changing forwarded headers. */
export function trackPairedControlTransport(
  request: ClientRequest,
  transport: ControlDeliveryTransport,
) {
  request.once("socket", (socket) => {
    const connected = () => {
      const { localAddress, localPort, remoteAddress, remotePort } = socket;
      if (
        localAddress !== "127.0.0.1" ||
        remoteAddress !== "127.0.0.1" ||
        !localPort ||
        !remotePort
      )
        return;
      const entry = { targetPort: remotePort, transport };
      upstreams.set(localPort, entry);
      socket.once("close", () => {
        if (upstreams.get(localPort) === entry) upstreams.delete(localPort);
      });
    };
    // Register the loopback pair before Node can flush the forwarded HTTP request.
    if (socket.connecting) socket.prependOnceListener("connect", connected);
    else connected();
  });
}

export function pairedControlTransport(socket: Socket): ControlDeliveryTransport | undefined {
  if (
    socket.localAddress !== "127.0.0.1" ||
    socket.remoteAddress !== "127.0.0.1" ||
    !socket.remotePort
  )
    return;
  const entry = upstreams.get(socket.remotePort);
  if (entry && entry.targetPort === socket.localPort) return entry.transport;
}
