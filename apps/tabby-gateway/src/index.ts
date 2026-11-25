import { createGatewayServer } from './server.js';

const gateway = createGatewayServer();

gateway.server.listen(gateway.config.port, gateway.config.host, () => {
  console.log(
    `[tabby-gateway] Listening on http://${gateway.config.host}:${gateway.config.port} (authMode=${gateway.config.authMode})`
  );
});

const shutdown = async () => {
  console.log('[tabby-gateway] Shutting down...');
  await gateway.close();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
