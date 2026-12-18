import { Section } from './Settings';
import ClaudeSetup from './terminal/ClaudeSetup';
import CodexSetup from './terminal/CodexSetup';
import { ai, CliStatus } from './terminal/client';

// AI Integration: the Claude Code and Codex CLIs of this computer. Not part of any project: every project's Melon Chat
// uses the same install and the same login (~/.claude, ~/.codex) and the same Melon Chat preferences.

export const usable = (c?: CliStatus | null) => !!(c?.installed && c.launches && c.auth?.loggedIn);

/** True when Claude Code or Codex is installed and logged in, so the Melon Chat can work. */
export async function aiReady() {
  const [claude, codex] = await Promise.all([ai.setup().catch(() => null), ai.codexSetup().catch(() => null)]);
  return usable(claude?.cli) || usable(codex?.cli);
}

export default function AiIntegrationPage({ open = false }: { open?: boolean }) {
  return (
    <div className="settings-page">
      <p className="muted">Shared by every project: one Claude Code login and one Codex login on this computer. At least one is needed for the Melon Chat.</p>
      <Section title="Claude Code Setup Manager" hint="Install, login, updates and preferences of the Melon Chat" defaultOpen={open}><ClaudeSetup /></Section>
      <Section title="Codex Setup Manager" hint="Install, login and updates of the OpenAI Codex CLI; engine for new chats" defaultOpen={open}><CodexSetup /></Section>
    </div>
  );
}
