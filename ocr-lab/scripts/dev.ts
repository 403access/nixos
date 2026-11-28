const server = Bun.spawn({
  cmd: ["bun", "--watch", "src/index.ts"],
  cwd: new URL("../", import.meta.url).pathname,
  stdout: "inherit",
  stderr: "inherit",
  stdin: "inherit",
});

const web = Bun.spawn({
  cmd: ["bunx", "vite"],
  cwd: new URL("../", import.meta.url).pathname,
  stdout: "inherit",
  stderr: "inherit",
  stdin: "inherit",
});

let stopping = false;
function stop(): void {
  if (stopping) return;
  stopping = true;
  try {
    server.kill();
  } catch {
    // already gone
  }
  try {
    web.kill();
  } catch {
    // already gone
  }
  process.exit(0);
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);

const exitCode = await Promise.race([server.exited, web.exited]);
stop();
process.exit(exitCode === 0 ? 0 : 1);
