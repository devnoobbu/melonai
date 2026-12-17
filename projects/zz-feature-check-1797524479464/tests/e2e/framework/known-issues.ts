// Checks of the E2E / Sanity journeys that are expected to fail because of a bug already known. A check tagged with one of
// these keys is reported as "Known bug" (not as a new failure) when it fails, and with "did not reproduce, fixed?" when it
// passes. Key = the bug's Jira key (or your own finding id), value = one line saying what goes wrong.
// When a bug is fixed and its check passes for a few runs, remove the tag from the check and its line here.

export const KNOWN_ISSUES: Record<string, string> = {
  // 'PROJ-123': 'Saving a record shows the old value until the page is reloaded',
};

export type KnownIssue = string;
export const knownIssueText = (key: string) => KNOWN_ISSUES[key] ?? '';
