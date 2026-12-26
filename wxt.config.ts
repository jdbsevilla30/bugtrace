import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'wxt';

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  vite: () => ({ plugins: [tailwindcss()] }),
  manifest: {
    name: 'BugTrace Feasibility',
    description:
      'Runs browser feasibility checks against the local BugTrace fixture.',
    incognito: 'not_allowed',
    permissions: ['activeTab', 'scripting', 'storage', 'webRequest'],
    action: { default_title: 'Start BugTrace fixture probe' },
    commands: {
      _execute_action: { suggested_key: { default: 'Ctrl+Shift+Y' } },
    },
  },
});
