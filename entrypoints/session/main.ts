import type { Command } from '@/lib/core/contracts';

interface Status {
  active?: { id: string; eventCount: number };
  last?: { eventCount: number; endReason?: string };
  error?: string;
}

const state = document.querySelector<HTMLParagraphElement>('#state')!;
const stop = document.querySelector<HTMLButtonElement>('#stop')!;
let active: Status['active'];

async function refresh() {
  try {
    const status: Status = await chrome.runtime.sendMessage({
      type: 'status',
    } satisfies Command);
    active = status.active;
    stop.disabled = !active;
    if (status.error) state.textContent = status.error;
    else if (active)
      state.textContent = `Recording · ${active.eventCount} saved events`;
    else if (status.last) {
      const reason = status.last.endReason?.replaceAll('-', ' ');
      state.textContent = `Recording ended (${reason}) · ${status.last.eventCount} saved events`;
    } else state.textContent = 'No recording is active.';
  } catch {
    active = undefined;
    stop.disabled = true;
    state.textContent =
      'Could not check the session. Refresh status to try again.';
  }
}

stop.addEventListener('click', async () => {
  if (!active) return;
  stop.disabled = true;
  try {
    await chrome.runtime.sendMessage({
      type: 'stop',
      sessionId: active.id,
    } satisfies Command);
  } finally {
    await refresh();
  }
});
document
  .querySelector('#refresh')
  ?.addEventListener('click', () => void refresh());
void refresh();
