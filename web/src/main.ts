import { mount } from 'svelte';
import './app.css';
import App from './App.svelte';
import { account } from './lib/account/account.svelte';
import { sync } from './lib/sync/sync.svelte';

// Once per page load: whether accounts exist, and any session to resume.
void account.init();
sync.attach();

const app = mount(App, {
  target: document.getElementById('app')!,
});

export default app;
