import { createRouter } from '@inkibra/denzel-bun';
import { redis } from './backends';
import { exampleHostGraph, exampleHostInfra } from './hosts';

const PORT = Number(process.env.PORT) || 8080;

export const router = createRouter(exampleHostGraph, exampleHostInfra);

export const serverConfig = {
  port: PORT,
  fetch: (request: Request) => router.fetch(request),
};

export function logServerStartup(port: number, isDev = false) {
  const mode = isDev ? '🔥 DEV' : '🚀 PROD';
  console.log(`${mode} Server running at http://localhost:${port}`);
  console.log('🌐 Hosts: localhost, 127.0.0.1');
  if (isDev) {
    console.log('⚡ React Fast Refresh enabled');
  }
}

export function setupGracefulShutdown(server: ReturnType<typeof Bun.serve>) {
  process.on('SIGINT', () => {
    console.log('\n🛑 Shutting down...');
    server.stop();
    redis.close();
    process.exit(0);
  });
}

export default serverConfig;
