import type { Workspace } from './workspace.js';

App({
  workspace: undefined as Workspace | undefined,
  async loadSuggestion() {
    await new Promise(resolve => setTimeout(resolve, 250));
    return '先完成最小可交付的一步。';
  },
});
