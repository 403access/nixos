import { startServer } from "./server";

const { server, lab } = startServer();

const shutdown = () => {
  console.log("\n[ocr-lab] shutting down");
  server.stop(true);
  lab.db.close();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
