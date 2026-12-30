import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createApi } from './http.js';
import { openInventory } from './inventory.js';
import { TOKEN_PATTERN } from './validation.js';

function start() {
  if (existsSync('.env')) process.loadEnvFile('.env');
  const { HOST = '127.0.0.1', PORT = '3101', DB_PATH = './data/estoque.sqlite', API_TOKEN } = process.env;
  if (!TOKEN_PATTERN.test(API_TOKEN ?? '')) throw new Error('Configure API_TOKEN no .env com pelo menos 32 caracteres.');
  if (!/^\d{1,5}$/.test(PORT) || Number(PORT) > 65535) throw new Error('PORT inválida.');
  const path = resolve(DB_PATH);
  mkdirSync(dirname(path), { recursive: true });
  const inventory = openInventory(path);
  const server = createApi(inventory, { token: API_TOKEN });
  server.once('error', (error) => {
    inventory.close();
    console.error(`Servidor indisponível (${error.code}).`);
    process.exitCode = 1;
  });
  const stop = () => {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    server.close(() => inventory.close());
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  server.listen(Number(PORT), HOST, () => console.log(`Estoque Seguro em http://${HOST}:${server.address().port}`));
}

try {
  start();
} catch (error) {
  console.error(`Falha ao iniciar: ${error.message}`);
  process.exitCode = 1;
}
