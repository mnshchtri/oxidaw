// Per-browser settings in localStorage: the input device, the manual
// offset, the metronome and the loopback calibration. Storage can be
// disabled (private windows, policies); then nothing is remembered, but
// every setting still works for the session.

export function stored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null; // storage disabled: fall back to defaults
  }
}

export function store(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // not remembered, but still used this session
  }
}
