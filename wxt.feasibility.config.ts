import { defineConfig } from 'wxt';
import phaseOne from './wxt.config';

export default defineConfig({
  ...phaseOne,
  entrypointsDir: 'feasibility',
  outDir: '.output/feasibility',
  manifest: {
    ...phaseOne.manifest,
    name: 'BugTrace Feasibility',
    description:
      'Runs browser feasibility checks against the local BugTrace fixture.',
    action: { default_title: 'Start BugTrace fixture probe' },
  },
});
