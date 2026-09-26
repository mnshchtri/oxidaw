# ADR-0012: Audio recording — hardware input through the engine, a capture ring drained by a Worker, takes as WAV assets

## Status
Accepted (2026-09-26; the user asked for it to work on every browser and OS, see §8). Pulls M4's recording bullet (`docs/MILESTONES.md`) ahead of M3 phases 3b–3d at the user's request, so a guitar can be recorded through an audio interface (e.g. a Focusrite Scarlett). M4's editing work (move/trim/split, loop) is unchanged and not part of this ADR. Builds on [ADR-0001](0001-audio-runtime-wasm-audioworklet.md) (engine in one AudioWorklet), [ADR-0002](0002-main-thread-audio-thread-communication.md) (SAB rings, no `Atomics.wait` on the main thread), [ADR-0009](0009-audio-tracks.md) (OPFS assets, sample memory), [ADR-0010](0010-tempo-map.md) (clips anchored in beats) and [ADR-0011](0011-effects.md) (layout v3, pre-fader inserts).

## Context

What's wanted: plug a guitar into an interface, choose it in the app, pick which input the guitar is on, arm a track, hit Record while the other tracks play, and get a clip lined up with the beat that plays back with everything else.

What the platform gives us, and what gets in the way:

- **Browsers see an interface as an ordinary audio input.** `navigator.mediaDevices.getUserMedia({ audio: { deviceId } })` opens it; `enumerateDevices()` lists devices, but only shows their names once permission has been granted. On Linux, Chrome reaches the interface through PipeWire/PulseAudio; on macOS through Core Audio; on Windows through WASAPI shared mode (no ASIO in browsers). Every route adds some buffering the app can't remove.
- **Voice processing is on by default.** Echo cancellation, noise suppression and automatic gain control are built for calls and ruin an instrument signal. They must be turned off explicitly, and the app should check `track.getSettings()` to see whether the browser honoured it.
- **Channels.** A 2-in interface like the Scarlett 2i2 arrives as one stereo stream: input 1 on the left, input 2 on the right. A guitar in input 1 is therefore "left only", and recording both channels would give a one-sided stereo clip. Interfaces with more inputs are usually limited to the first two by the browser and OS mixer; that is a limitation of the platform, not something this ADR can fix.
- **Sample rate.** The AudioContext runs at the project rate (ADR-0009). If the interface runs at another rate, the browser resamples the input. That works, but adds a little latency and CPU.
- **Latency.** What the player hears is late by the output latency; what is recorded is late by the input latency. A take recorded while listening to the other tracks therefore lands late by roughly the *round trip*, typically 10–40 ms in a browser. It has to be shifted earlier, or it sounds out of time. The browser reports estimates (`AudioContext.outputLatency` + `baseLatency`, and the input track's `getSettings().latency` in Chrome), but they are often wrong by several milliseconds. Only a loopback measurement is exact.
- **Monitoring.** Hearing the guitar through the browser means hearing it a full round trip late, which most players find hard to play with. Interfaces solve this in hardware (Focusrite's **Direct Monitor** switch). Software monitoring is still useful for hearing the track's effects, and later for amp simulation.
- **The engine can't allocate and has no I/O**, and the main thread's `requestAnimationFrame` loop stops in a background tab. A recording must keep going when the user switches tabs, and minutes of audio can't sit in fixed-size engine memory.
- **The engine already has an input.** `oxidaw_process(ptr_in, ptr_out, frames)` and `oxidaw_audio_in_ptr()` exist since M1, but the worklet passes no input and the engine ignores it.

## Options Considered

**1. Where input is captured**

- **A. `MediaRecorder`.** It produces compressed Opus/WebM, has no sample-accurate start time and can't be aligned to the playhead. Rejected.
- **B. A separate recorder AudioWorkletNode.** It could copy input into its own ring. But two unconnected nodes in the same graph run in an unspecified order, so a take could be off by a whole render quantum relative to the playhead, and monitoring would still need a path through the engine. Rejected.
- **C. The engine's own input.** A `MediaStreamAudioSourceNode` is connected to the engine's AudioWorkletNode, the worklet copies `inputs[0]` into the engine's input buffer, and the engine sees each input block together with the playhead of the same block. **Chosen.** Alignment is exact by construction, input metering and monitoring live in the same place as output metering and mixing, and it is the design ARCHITECTURE §7 already sketched.

**2. How captured audio leaves the audio thread**

- **A. `postMessage` of each block from the worklet.** It allocates on the audio thread (a new message per block), which violates ADR-0001. Rejected.
- **B. The main thread drains a SAB ring on each animation frame.** It stops in background tabs, so the ring overflows. Rejected.
- **C. A capture ring in shared memory, drained by a dedicated recorder Worker.** **Chosen.** Workers may block with `Atomics.wait` and aren't throttled like `requestAnimationFrame`. The Worker writes straight to OPFS with a synchronous access handle, so memory use stays flat however long the take is.

**3. What a take is stored as**

- **A. Raw `f32` in engine sample memory only.** It would be lost on reload and wouldn't be a normal asset. Rejected.
- **B. A 32-bit float WAV file in OPFS, registered as an ordinary asset.** **Chosen.** Once written, the take goes through the existing asset path: it is decoded from OPFS on session open, gets peaks, and uploads to sample memory. There's no second kind of audio, and future export and backend upload treat takes like imports. Float WAV loses nothing (no quantisation, no clipping above 0 dBFS in the file).

**4. Latency compensation**

- **A. Browser estimates only.** Zero setup, but often wrong by 5–10 ms.
- **B. Loopback calibration only.** Exact, but a cable is needed before the first recording.
- **C. Both.** **Chosen.** Use the estimate by default; a calibration tool plays a click out of an output, records it back through an input connected by a cable (or the interface's loopback), measures the actual round trip and stores it per device. The measured value replaces the estimate. A manual offset (ms) is available too.

## Decision

### 1. Devices and permissions (main thread)

- **Settings → Audio input:** a device picker (from `enumerateDevices()`, after asking for permission once), an input level meter and the latency value in use (estimated or calibrated). The chosen `deviceId` and the latency values are stored per browser in `localStorage`, not in the project: they belong to the machine, not the song.
- **Opening the input:** `getUserMedia({ audio: { deviceId: { exact }, channelCount: { ideal: 2 }, echoCancellation: false, noiseSuppression: false, autoGainControl: false, latency: { ideal: 0 } } })`, then check `getSettings()`. If voice processing is still on, show a warning instead of recording silently through it.
- The input is opened when a track is armed (or the settings meter is open) and closed when none is, so the browser's "microphone in use" indicator means something.
- `devicechange` events refresh the picker. If the interface is unplugged mid-take, the take so far is kept and the user is told.
- Recording requires the SAB transport (cross-origin isolation). The MessagePort fallback shows why recording is unavailable, as it already does for playback.

### 2. Engine: input, monitoring, capture

- **Graph:** `MediaStreamAudioSourceNode → engine AudioWorkletNode (numberOfInputs: 1, 2 channels)`. The worklet copies `inputs[0]` into the engine's input buffer (a mono input is duplicated to both channels; no input gives silence).
- **Input meter:** peak per input channel, with the same ballistics as the track meters, in a new meters entry (65, after the 64 track slots — the meters region had room, so the capture block doesn't carry it; see Amendments).
- **Monitoring:** a track's *monitor input* setting (off, input 1, input 2, inputs 1+2) mixes that input into the track's bus **before its insert chain**. Monitored guitar therefore goes through the track's EQ and effects, then gain and pan, like a clip. The default is **off**, and the UI recommends the interface's Direct Monitor.
- **Capture:** while capture is on, the engine appends every input block (both channels, interleaved `f32`) to the capture ring, preceded by the timeline frame of the block's first sample when the transport is playing, or a "stopped" marker. The engine doesn't know about tracks or takes; it just captures what comes in with timestamps. Main-thread code does the rest.
- **Overflow:** if the ring is full, the block is dropped and counted in the ring's `dropped` counter. It's never blocked on. The Worker reports a gap, and the take is marked as having a dropout.

### 3. Shared-memory layout v4

`OXIDAW_LAYOUT_VERSION = 4`, a strict extension of v3. The exact offsets are frozen in ARCHITECTURE §10 when the code lands.

- **Capture control block,** at a fixed offset right after the tempo tables (the header's 64 bytes are all in use since v3, so it gets no header field, like the telemetry block). Three cache lines: engine-written `{ write_index u32, dropped u32 }`, Worker-written `{ read_index u32 }`, and main-written `{ ring_byte_offset u32, ring_capacity u32 }`.
- **The ring** lives in grown linear memory, like the effect arena. It holds `ring_capacity` fixed-size **records**, one per rendered chunk: a 16-byte header `{ timeline_frame u32 (0xFFFFFFFF = transport stopped), frames u32, reserved ×2 }` and then 128 interleaved stereo `f32` frames (1040 bytes). The main thread sizes it for ~4 s (≈1500 records at 48 kHz, 1.5 MB) and publishes offset and capacity before sending `CMD_CAPTURE`. The indices are free-running `u32` record counters: the engine writes a record and then stores `write_index` with `Release`, and the ring is full when `write_index − read_index = ring_capacity`. Recording per chunk rather than per block keeps each record's timestamp exact even when a command splits a block.
- **Commands:**
  - `260 CMD_CAPTURE`: `value` 1 = capture on, 0 = off.
  - `261 CMD_TRACK_MONITOR`: `target_id` = track slot, `value` = 0 off, 1 input 1, 2 input 2, 3 both.

### 4. Recorder Worker and takes

- The Worker receives the shared memory and the project's OPFS directory. While capture is on it drains the ring every ~20 ms on a timer (see Amendments).
- **Pre-roll:** captured audio while the transport is stopped is discarded. So is audio before the record start point.
- **Per armed track:** the Worker writes the channels that track records (input 1, input 2, or both) to its own file, `projects/<projectId>/audio/<assetId>`, as a 32-bit float WAV. The header is written first and its sizes patched on stop. Two armed tracks on inputs 1 and 2 record two mono takes from the same stream.
- **On stop:** the Worker closes the files and returns, per take, the timeline frame of its first sample, its length and whether a dropout happened. The main thread then:
  1. subtracts the latency compensation (in frames) from the start frame;
  2. converts it to a beat through the tempo map (ADR-0010);
  3. adds the asset (`fileName` "`<track name>` take `<n>`.wav") and a clip in **one undo step**;
  4. loads the asset through the existing decode path.
- **Overlaps:** a take is added as a new clip on top of whatever is there, and overlapping clips sum, as today. Comping, punch-in/out and loop recording are out of scope.

### 5. Project schema v5

- `Track.input`: `'in1' | 'in2' | 'stereo'` (default `'in1'`, for a guitar or mic in input 1) and `Track.monitor`: `boolean` (default `false`). Record arm is **not** saved: a session should never open already armed.
- Migration v4 → v5 adds the defaults. Validation rejects any other values.

### 6. UI

- **Track header:**
  - **Arm** button (record-enable, red when armed).
  - **Input** selector (In 1 / In 2 / In 1+2).
  - **Monitor** toggle.
  - A small **input level meter** while armed.
- **Transport:** a **Record** button (shortcut **R**). It starts playback from the playhead with capture on; Stop ends the take. Record is disabled with a tooltip when no track is armed or no input is open.
- **Clip:** a take with a dropout shows a warning icon.
- **Latency calibration** (Settings → Audio input): step-by-step instructions (connect an output to an input with a cable, or enable the interface's loopback), play a click, find its onset in the recording, show and store the measured round trip. Include a "test again" check.

### 7. Delivery in two phases, one PR each

| Phase | Contents |
|---|---|
| **R1 — record** | Device picker and permission, engine input path, input meter, layout v4 capture ring, recorder Worker, float WAV takes as assets, arm/input/monitor per track, schema v5, Record button, compensation from the browser's latency estimate plus a manual offset. |
| **R2 — timing** | Loopback latency calibration tool; **metronome** (an engine click from the tempo table, with a 1-bar count-in option), since recording to a grid without one is hard. |

Each phase ends green and is reported before the next one starts. Tests:
- Unit tests for the WAV writer, ring draining (wrap-around, dropped blocks), channel splitting, compensation arithmetic and schema migration.
- An engine test that capture timestamps match the playhead.
- Playwright tests using Chrome's fake audio capture (`--use-fake-device-for-media-stream`, `--use-fake-ui-for-media-stream`) to record a take and check a clip appears, aligned, and survives a reload.

A real interface can't be tested in CI; the user tests with the Scarlett.

### 8. Browser and OS support

The target is every current browser that has what the engine already needs (cross-origin isolation, `SharedArrayBuffer`, AudioWorklet): Chrome, Edge, Firefox and Safari on Windows, macOS and Linux, and Safari on iPadOS/iOS with a class-compliant USB interface. The differences that matter:

| Concern | Chrome / Edge | Firefox | Safari (macOS, iOS) |
|---|---|---|---|
| Input at a rate other than the context's | resampled by the browser | **throws `NotSupportedError`** | resampled by the browser |
| `outputLatency` | yes | yes | **missing** → `baseLatency` only |
| Input `getSettings().latency` | yes | no | no |
| `channelCount: 2` from a 2-in interface | yes | yes | yes (iOS: depends on the interface) |
| OPFS sync access handle in a Worker | yes | yes | yes (15.2+) |

- **Firefox rate mismatch:** when connecting the input throws `NotSupportedError`, the input is opened in a second, input-only AudioContext at the device's rate. A tiny bridge worklet there writes the input into a small SAB ring, and the engine's worklet reads that ring and resamples it (linear interpolation plus a drift-correcting fill level) to the project rate before handing it to the engine. The bridge's buffering is added to the latency estimate. Both contexts are clocked by the same output device, so drift is tiny. The UI suggests setting the interface to the project rate to avoid the bridge.
- **Latency estimate:**
  - the estimate is `baseLatency + (outputLatency ?? 0) + (input latency ?? 0)`, plus the bridge's buffering when it's used;
  - wherever a browser reports less, the manual offset and the calibration (R2) fill the gap;
  - the settings panel shows which parts were reported.
- **iOS:** the AudioContext has to be resumed by a tap (as today), and the input must be opened from a user gesture too. The arm button counts as one.
- Browsers without `SharedArrayBuffer` (the MessagePort fallback) can't record, as they can't play clips; the UI says why.
- **Testing:** CI runs the Playwright suite on Chromium with a fake input device. Firefox and Safari are checked by hand with a real interface and listed in the phase report.

### 9. Explicitly not in scope

- ASIO, exclusive mode, or more than two input channels (browser/OS limits).
- Punch-in/out, loop recording, take lanes and comping (M4 editing work).
- MIDI recording (M7).
- Amp simulation (a later effect; monitoring through the insert chain is what makes it possible).
- Uploading takes to the backend (M5).

## Amendments during R1 (2026-09-26)

- **Input meter in the meters region.** §3 first put `input_peak_l/r` in the capture block's engine line. The meters region (`0x400` bytes) had room for a 66th entry, so the input meter is entry `1 + MAX_TRACKS` and is read with the other meters; the capture block's engine line is just `{ write_index, dropped }`.
- **Timer drain, not `Atomics.wait`.** A Worker blocked in `Atomics.wait` can't receive its `stop` message until the wait times out, and waiting in short slices is a timer by another name. The Worker drains on a 20 ms `setInterval`; the ring holds ~4 s, 200× that.
- **Monitoring only while armed.** `Track.monitor` is saved, but the engine hears a track's input only while the track is armed and the input is open. Otherwise reopening a project with monitoring on would need the input, which a session must never open by itself (§1, §5).
- **Takes are decoded before they're added.** §4 adds the clip and then loads the asset. R1 decodes first and adds all takes that decoded in one undo step, so a take that fails to load never leaves a broken clip. A take whose compensated start falls before the timeline's start keeps its start at 0 and trims the early frames through `offsetFrames`.
- **The Input drawer is part of the session,** next to Mixer and Engine, not a separate settings page (there is none yet). It holds the device picker, input meter, the latency parts (and which were reported), the manual offset, the voice-processing warning, the Firefox bridge note and the Direct Monitor tip.
- **Track rows are 84 px** (were 76) to fit the input selector, monitor toggle and meter under the mute/solo row.

## Consequences

- **Good:**
  - Takes are sample-aligned to the playhead by construction.
  - Recording survives background tabs.
  - Memory stays flat for long takes.
  - Takes are ordinary assets.
  - Monitoring gets the track's effects for free.
- **Latency:** without calibration, compensation is only as good as the browser's estimate. The calibration tool arrives in R2.
- **Software monitoring** is a full round trip late in a browser. Direct Monitor on the interface is the recommended setup, and the UI says so.
- **Layout v4 and schema v5 bumps,** both strict extensions with a migration.
- **Order of work:** M3 phases 3b–3d wait until R1 and R2 are done. PR #7 (3a) should be merged first so this work sits on top of it.

## Links

- MDN: `MediaDevices.getUserMedia()`, `MediaTrackConstraints` (`echoCancellation`, `noiseSuppression`, `autoGainControl`, `channelCount`, `latency`), `AudioContext.outputLatency`, `FileSystemSyncAccessHandle`.
- ARCHITECTURE §7 (recording sequence), §10 (layout).
