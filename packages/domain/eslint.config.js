import js from '@eslint/js'
import { defineConfig, globalIgnores } from 'eslint/config'
import tseslint from 'typescript-eslint'

// Pureza de dominio: solo imports relativos internos; sin framework, SDK externos, E/S ni reloj/azar implícito.
export default defineConfig([
  globalIgnores(['dist', 'reports', '.stryker-tmp', 'coverage']),
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    files: ['src/**/*.ts'],
    ignores: ['src/**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^(?!\\./|\\.\\./)',
              message: 'El dominio es puro: solo se permiten imports relativos dentro de @nexus/domain.',
            },
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        'fetch',
        'process',
        'window',
        'document',
        'localStorage',
        'sessionStorage',
        'WebSocket',
        'setTimeout',
        'setInterval',
        'Deno',
        'globalThis',
        'global',
        'console',
        'crypto',
        'performance',
        'Buffer',
        'require',
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ImportExpression',
          message: 'El dominio es puro: no se permiten imports dinámicos.',
        },
        {
          selector: 'CallExpression[callee.object.name="Date"][callee.property.name="now"]',
          message: 'El dominio es puro: pasa el reloj como parámetro en vez de leer Date.now().',
        },
        {
          selector: 'NewExpression[callee.name="Date"][arguments.length=0]',
          message: 'El dominio es puro: pasa el reloj como parámetro en vez de construir new Date().',
        },
        {
          selector: 'CallExpression[callee.object.name="Math"][callee.property.name="random"]',
          message: 'El dominio es puro: no uses Math.random() dentro del dominio.',
        },
      ],
    },
  },
])
