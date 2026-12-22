import { existsSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  consumeReadDelivery,
  inspectReadDeliveryInstance,
  openReadDeliveryAuthority,
  ReadDeliveryError,
  type ReadDeliveryAuthority,
  type ReadDeliveryTicket,
} from "../../../../packages/backend/src/sessions/read-delivery-coordination";

const dataDir = process.argv[2]!;
let host: ReadDeliveryAuthority | undefined;

process.on(
  "message",
  ({ operation, ticket }: { operation: string; ticket: ReadDeliveryTicket }) => {
    try {
      switch (operation) {
        case "open":
          host = openReadDeliveryAuthority(dataDir);
          process.send?.({ instance: host.instance });
          break;
        case "inspect":
          process.send?.({ instance: inspectReadDeliveryInstance(dataDir) });
          break;
        case "register":
          if (!host) throw new Error("test authority missing");
          process.send?.({ ticket: host.register("body", host.observe()) });
          break;
        case "consume":
          consumeReadDelivery(dataDir, ticket.instance, ticket, "body", () =>
            process.send?.({ value: "body" }),
          );
          break;
        case "hold-delivery":
          consumeReadDelivery(dataDir, ticket.instance, ticket, "body", () => {
            process.send?.({ value: "entered" });
            const release = path.join(dataDir, "fixture-release");
            const deadline = performance.now() + 4_000;
            const pause = new Int32Array(new SharedArrayBuffer(4));
            while (!existsSync(release)) {
              if (performance.now() >= deadline) throw new Error("test barrier timed out");
              Atomics.wait(pause, 0, 0, 1);
            }
            process.send?.({ value: "body" });
          });
          break;
        case "crash-after-commit": {
          if (!host) throw new Error("test authority missing");
          const database = new DatabaseSync(path.join(dataDir, "fixture.sqlite"));
          database.exec("CREATE TABLE item (body TEXT); INSERT INTO item VALUES ('original')");
          host.write(() => {
            database.exec("BEGIN; UPDATE item SET body = 'changed'; COMMIT");
            process.exit(19);
          });
          break;
        }
        default:
          throw new Error("invalid test operation");
      }
    } catch (error) {
      process.send?.({ error: error instanceof ReadDeliveryError ? error.reason : String(error) });
    }
  },
);

process.on("disconnect", () => host?.close());
