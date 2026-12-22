// Install the packaged .vsix into the Default VS Code profile and every named profile.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const code = '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code';
const vsix = 'claude-account-per-window.vsix';
const storage = join(homedir(), 'Library/Application Support/Code/User/globalStorage/storage.json');

let profiles = [];
try {
  profiles = (JSON.parse(readFileSync(storage, 'utf8')).userDataProfiles || []).map((p) => p.name);
} catch {
  // No named profiles.
}

for (const profile of [undefined, ...profiles]) {
  const args = ['--install-extension', vsix, '--force'];
  if (profile) {
    args.push('--profile', profile);
  }
  execFileSync(code, args, { stdio: ['ignore', 'ignore', 'ignore'] });
  console.log(`Installed into ${profile ? `profile "${profile}"` : 'the Default profile'}`);
}
