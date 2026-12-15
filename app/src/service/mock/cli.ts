// Stand-alone mock service: node dist/main/mock-service.cjs --socket <path> [--scenario <name>] [--animate]
import { MockService, serveMock } from './server';
import { SCENARIOS } from './scenarios';
import type { ScenarioName } from './scenarios';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const socket = arg('socket');
if (!socket) {
  console.error(`usage: mock-service --socket <path> [--scenario ${SCENARIOS.join('|')}] [--animate]`);
  process.exit(2);
}
const scenario = (arg('scenario') ?? 'up_to_date') as ScenarioName;
const verbose = process.argv.includes('--verbose');
const service = new MockService({ scenario, animate: process.argv.includes('--animate'), log: verbose ? m => console.log(m) : undefined });
serveMock(socket, service).then(srv => {
  console.log(JSON.stringify({ event: 'mock-service-listening', socket, scenario }));
  const stop = () => { service.dispose(); void srv.close().then(() => process.exit(0)); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
});
