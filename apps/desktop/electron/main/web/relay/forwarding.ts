import type { ControlDeliveryTransport } from "@agentkib/backend/control-delivery-trace";
import { REMOTE_ROUTE_BASE } from "@agentkib/runtime-protocol";
import type {
  ClientRequest,
  IncomingHttpHeaders,
  IncomingMessage,
  Server,
  ServerResponse,
} from "node:http";
import { Transform, type Duplex } from "node:stream";
import { isReadDeliveryPath } from "../conversation-transport";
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

const controlIngress = new WeakMap<
  IncomingMessage,
  {
    transport: ControlDeliveryTransport;
    current(): boolean;
  }
>();

export function pairedControlIngress(request: IncomingMessage) {
  return controlIngress.get(request);
}

/** Dispatch with the real TLS response or upgraded socket, avoiding an intermediate reply. */
export function forwardPairedIngress(
  server: Server | undefined,
  request: IncomingMessage,
  destination: [response: ServerResponse] | [socket: Duplex, head: Buffer],
  transport: ControlDeliveryTransport,
  current: () => boolean,
): boolean {
  if (!server) return false;
  if (destination.length === 1) {
    const path = URL.parse(request.url ?? "/", "https://localhost")?.pathname;
    if (
      request.method !== "GET" ||
      !path?.startsWith(REMOTE_ROUTE_BASE + "/") ||
      !isReadDeliveryPath(path)
    )
      return false;
  }
  const event = destination.length === 1 ? "request" : "upgrade";
  if (!server.listenerCount(event)) {
    request.socket.destroy();
    return true;
  }
  controlIngress.set(request, { transport, current });
  request.headers = forwardedHeaders(request.headers);
  server.emit(event, request, ...destination);
  return true;
}

export function upgradeResponseHead(response: IncomingMessage, close = false): string {
  let result = `HTTP/${response.httpVersion} ${response.statusCode} ${response.statusMessage}\r\n`;
  for (let index = 0; index < response.rawHeaders.length; index += 2) {
    if (close && response.rawHeaders[index].toLowerCase() === "connection") continue;
    result += `${response.rawHeaders[index]}: ${response.rawHeaders[index + 1]}\r\n`;
  }
  return result + (close ? "Connection: close\r\n\r\n" : "\r\n");
}

export function forwardUpgradeRejectionBody(
  incoming: IncomingMessage,
  socket: Duplex,
  close: () => void,
) {
  // Discard rejected input so unread TLS records cannot stall a large reply.
  socket.resume();
  // IncomingMessage has removed chunk framing. Re-encode it (including
  // trailers) while letting pipe enforce backpressure on the raw TLS socket.
  if (/\bchunked\s*$/i.test(incoming.headers["transfer-encoding"] ?? "")) {
    const framed = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        callback(
          null,
          Buffer.concat([
            Buffer.from(`${chunk.length.toString(16)}\r\n`),
            chunk,
            Buffer.from("\r\n"),
          ]),
        );
      },
      flush(callback) {
        let ending = "0\r\n";
        for (let index = 0; index < incoming.rawTrailers.length; index += 2)
          ending += `${incoming.rawTrailers[index]}: ${incoming.rawTrailers[index + 1]}\r\n`;
        callback(null, ending + "\r\n");
      },
    });
    framed.on("error", close);
    incoming.pipe(framed).pipe(socket);
  } else incoming.pipe(socket);
}
