import { defineConfig } from 'vitest/config';

// `.py` helpers are bundled as text (scripts/build-main.mjs, loader '.py': 'text'): same here.
const pyText = { name: 'py-text', transform: (code: string, id: string) => (id.endsWith('.py') ? `export default ${JSON.stringify(code)};` : null) };

export default defineConfig({ plugins: [pyText], test: { include: ['tests/unit/**/*.test.ts'], environment: 'node' } });
