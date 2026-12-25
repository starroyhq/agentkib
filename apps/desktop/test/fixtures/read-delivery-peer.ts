import { spawnSync } from "node:child_process";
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
          process.send?.({
            value: consumeReadDelivery(dataDir, ticket.instance, ticket, "body", () => "body"),
          });
          break;
        case "hold-delivery": {
          const value = consumeReadDelivery(dataDir, ticket.instance, ticket, "body", () => {
            process.send?.({ value: "entered" });
            const barrier = spawnSync(
              process.execPath,
              [
                "-e",
                "process.stdin.once('data', () => process.exit(0)); process.stdin.once('end', () => process.exit(1));",
              ],
              { stdio: [0, "ignore", "ignore"], timeout: 4_000, windowsHide: true },
            );
            if (barrier.status !== 0) throw new Error("test barrier failed");
            return "body";
          });
          process.send?.({ value });
          break;
        }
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
