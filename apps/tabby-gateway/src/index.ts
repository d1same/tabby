import { createGatewayServer } from './server.js';

const gateway = createGatewayServer();

gateway.server.listen(gateway.config.port, gateway.config.host, () => {
  console.log(
    `[tabby-gateway] Listening on http://${gateway.config.host}:${gateway.config.port} (authMode=${gateway.config.authMode})`
  );
});

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('[tabby-gateway] Shutting down...');
  const forceTimer = setTimeout(() => process.exit(0), 5_000);
  forceTimer.unref();
  try {
    await gateway.close();
  } catch (err) {
    console.error('[tabby-gateway] Shutdown error:', err);
  }
  process.exit(0);
};

process.on('unhandledRejection', (reason) => {
  console.error('[tabby-gateway] Unhandled promise rejection:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[tabby-gateway] Uncaught exception:', err);
});

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
