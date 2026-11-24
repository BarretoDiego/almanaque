import { createAgendaServer } from "./server.ts";

const handle = createAgendaServer();
const { host, port, serverName, demoMode } = handle.config;

handle.server.listen(port, host, () => {
  console.log(
    `[Agenda Hub] "${serverName}" listening on http://${host}:${port}` +
      (demoMode ? " (DEMO_MODE=1)" : "") +
      " — CalDAV/CardDAV ready at /dav/",
  );
});

const shutdown = async () => {
  console.log("[Agenda Hub] Shutting down...");
  await handle.close();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
