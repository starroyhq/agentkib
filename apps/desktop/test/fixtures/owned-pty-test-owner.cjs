const { spawn } = require("node:child_process");

// The outer test may die before sending the command or while it is running.
// Install this guard before acknowledging startup, with a total lifetime cap.
process.once("disconnect", () => process.exit(0));
if (!process.connected) process.exit(0);
setTimeout(() => process.exit(0), 15_000);

function report(message) {
  if (process.connected) {
    process.send(message, (error) => {
      if (error) process.exit(0);
    });
  }
}

process.once("message", ([file, args]) => {
  if (!process.connected) process.exit(0);
  const child = spawn(file, args, { detached: true, stdio: ["ignore", 1, 2] });
  child.once("spawn", () => report({ phase: "launched", pid: child.pid }));
  child.once("error", (error) => report({ phase: "launch-error", message: error.message }));
  child.once("exit", (code, signal) => report({ phase: "child-exit", code, signal }));
});

report({ phase: "ready", pid: process.pid });
