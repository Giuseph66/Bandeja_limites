#!/usr/bin/env node

import { startServer } from "./src/server.mjs";

const host = "127.0.0.1";
const port = Number(process.env.BANDEJA_LIMITE_PORT || 8765);
const server = startServer({ host, port });

function shutdown() {
  server.close(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
