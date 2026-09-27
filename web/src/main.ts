import { mount } from 'svelte';
import './app.css';
import App from './App.svelte';
import { account } from './lib/account/account.svelte';
import { sessionAudio } from './lib/audio/session-audio.svelte';
import { sync } from './lib/sync/sync.svelte';

// Once per page load: whether accounts exist, and any session to resume.
void account.init();
sync.attach();
// Audio imported in another browser comes from the account.
sessionAudio.remoteAsset = (projectId, assetId) => sync.assetUrl(projectId, assetId);

const app = mount(App, {
  target: document.getElementById('app')!,
});

export default app;
