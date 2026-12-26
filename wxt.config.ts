import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'wxt';

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  vite: () => ({ plugins: [tailwindcss()] }),
  manifest: {
    name: 'BugTrace',
    description: 'Records local diagnostic sessions.',
    incognito: 'not_allowed',
    permissions: ['activeTab', 'scripting', 'storage', 'webRequest'],
    action: { default_title: 'Start recording or open BugTrace' },
    commands: {
      _execute_action: { suggested_key: { default: 'Ctrl+Shift+Y' } },
    },
  },
});
