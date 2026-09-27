<script lang="ts">
  // The hub's account corner (ADR-0017 §2): nothing when the server has no
  // accounts, a Sign in button when signed out, the email and Sign out
  // when signed in. The form switches between signing in and creating an
  // account; passwords are 10 to 128 characters and nothing else. The
  // form opens as a popover under the button.
  // Signing out uploads unsent changes, then removes the account's
  // projects from this browser; if the upload fails, it asks first.
  import { sync } from '../sync/sync.svelte';
  import { account, accountErrorMessage } from './account.svelte';

  const PASSWORD_MIN = 10;
  const PASSWORD_MAX = 128;

  let open = $state(false);
  let mode = $state<'login' | 'register'>('login');
  let email = $state('');
  let password = $state('');
  let busy = $state(false);
  let error = $state<string | null>(null);
  let unsent = $state(false);

  function show(which: 'login' | 'register'): void {
    mode = which;
    error = null;
    open = true;
  }

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    busy = true;
    error = null;
    try {
      if (mode === 'register') await account.register(email, password);
      else await account.login(email, password);
      open = false;
      password = '';
    } catch (e) {
      error = accountErrorMessage(e);
    } finally {
      busy = false;
    }
  }

  async function signOut(force = false): Promise<void> {
    busy = true;
    error = null;
    try {
      if (!force && !(await sync.flushAll())) {
        unsent = true;
        return;
      }
      unsent = false;
      const user = account.user;
      if (user) await sync.forget(user.id);
      await account.logout();
    } catch (e) {
      error = accountErrorMessage(e);
    } finally {
      busy = false;
    }
  }
</script>

{#if account.available}
  <div class="account" data-testid="account-panel">
    {#if account.user}
      <span class="email" data-testid="account-email">{account.user.email}</span>
      <button type="button" disabled={busy} onclick={() => signOut()} data-testid="sign-out-button">
        Sign out
      </button>
      {#if unsent}
        <div class="account-form" role="alertdialog" data-testid="unsent-changes">
          <p>
            Some changes couldn't be uploaded, and signing out removes your account's projects from
            this browser. Sign out anyway and lose them?
          </p>
          <div class="actions">
            <span class="spacer"></span>
            <button type="button" onclick={() => (unsent = false)}>Stay signed in</button>
            <button type="button" class="danger" disabled={busy} onclick={() => signOut(true)}>
              Sign out anyway
            </button>
          </div>
        </div>
      {/if}
      {#if error}
        <p class="error" role="alert" data-testid="account-error">{error}</p>
      {/if}
    {:else}
      <button
        type="button"
        aria-expanded={open}
        onclick={() => (open ? (open = false) : show('login'))}
        data-testid="sign-in-button"
      >
        Sign in
      </button>
    {/if}

    {#if open && !account.user}
      <form class="account-form" onsubmit={submit} data-testid="account-form">
        <h2>{mode === 'register' ? 'Create an account' : 'Sign in'}</h2>
        <p class="note">
          Keep projects in your account to open them in any browser you sign in to.
        </p>
        <label>
          Email
          <input
            type="email"
            autocomplete="email"
            required
            bind:value={email}
            data-testid="account-email-input"
          />
        </label>
        <label>
          Password
          <input
            type="password"
            autocomplete={mode === 'register' ? 'new-password' : 'current-password'}
            required
            minlength={mode === 'register' ? PASSWORD_MIN : undefined}
            maxlength={PASSWORD_MAX}
            bind:value={password}
            data-testid="account-password-input"
          />
          {#if mode === 'register'}
            <span class="hint">At least {PASSWORD_MIN} characters.</span>
          {/if}
        </label>
        {#if error}
          <p class="error" role="alert" data-testid="account-error">{error}</p>
        {/if}
        <div class="actions">
          {#if mode === 'login'}
            <button type="button" class="link" onclick={() => show('register')}>
              Create an account
            </button>
          {:else}
            <button type="button" class="link" onclick={() => show('login')}>
              I have an account
            </button>
          {/if}
          <span class="spacer"></span>
          <button type="button" onclick={() => (open = false)}>Cancel</button>
          <button type="submit" class="primary" disabled={busy} data-testid="account-submit">
            {mode === 'register' ? 'Create account' : 'Sign in'}
          </button>
        </div>
      </form>
    {/if}
  </div>
{/if}

<style>
  .account {
    position: relative;
    display: flex;
    align-items: center;
    gap: 0.6rem;
  }

  .email {
    font-size: 0.8rem;
    color: var(--dw-text-dim);
  }

  /* A popover under the header's Sign in button. */
  .account-form {
    position: absolute;
    top: calc(100% + 0.4rem);
    right: 0;
    z-index: 10;
    width: 20rem;
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
    padding: 1.25rem;
    background: var(--dw-panel);
    border: 1px solid var(--dw-border);
    border-radius: 8px;
  }

  h2 {
    margin: 0;
    font-size: 1rem;
  }

  label {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    font-size: 0.8rem;
    color: var(--dw-text-dim);
  }

  .note,
  .hint {
    margin: 0;
    font-size: 0.75rem;
    color: var(--dw-text-dim);
  }

  .error {
    margin: 0;
    color: var(--dw-danger);
    font-size: 0.8rem;
  }

  .actions {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .spacer {
    flex: 1;
  }

  .link {
    background: transparent;
    border-color: transparent;
    color: var(--dw-accent);
    padding-left: 0;
  }
</style>
