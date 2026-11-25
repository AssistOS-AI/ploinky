import { assessGeneratedIgnoreState, runGit } from '../skills/exportExclusions.mjs';
import { refuseRegisteredGitCwd } from '../editableRepos/registry.mjs';

// Default generated-state assessment for every verified Git update (P4).
// Runs under the checkout lock before dirty classification. A `.gitignore`
// Ploinky block is restored only with an exact write receipt; anything else
// (a user edit, or a write interrupted before its receipt) is preserved and
// reported with the assessor's code (for example
// `unverified-ignore-block-preserved`).
// A registered editable checkout never reaches this assessment (the verified
// update refuses it first); the guarded runner keeps that true here as well.
export function assessGeneratedCheckoutState({ repoPath }) {
    return assessGeneratedIgnoreState({ repoPath, git: refuseRegisteredGitCwd(runGit) });
}
