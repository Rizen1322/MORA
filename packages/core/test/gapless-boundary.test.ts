import { expect, it } from 'vitest';
import { MixerCore, type MixerEvent } from '../src/engine/mixer.ts';

function render(frames: number, block: number, ready = true, trigger = frames) {
  const events: MixerEvent[] = [];
  const mixer = new MixerCore(48000, event => events.push(event));
  for (const [deck, token] of [[0, 'A'], [1, 'B']] as const) {
    mixer.load(deck, token, frames, 0);
    if (deck === 1 && !ready) continue;
    const pcm = Float32Array.from({ length: frames }, (_, i) => .2 * Math.sin(i * (deck ? .07 : .04)));
    mixer.feed(deck, token, 0, pcm, pcm);
  }
  mixer.start(0, 'A', 0);
  mixer.arm({ planId: 'album', method: 'gapless', fromToken: 'A', toToken: 'B', triggerFrame: trigger,
    entryFrame: 0, durationFrames: 1, gapFrames: 0, swapFrame: 0, tempoB: [[0, 1]], lanes: [] });
  const left = new Float32Array(block), right = new Float32Array(block);
  for (let i = 0; i < frames + 2048; i += block) mixer.process(left, right, block);
  return { events, audible: left.some(value => Math.abs(value) > .05) };
}

it.each([[16383, 128], [16384, 128], [16385, 128], [16384, 512]])(
  'plays B at the exact end of A (%i frames, %i-frame blocks)', (frames, block) => {
    const { events, audible } = render(frames, block);
    expect(events.filter(e => e.type === 'transitionStart')).toEqual([
      { type: 'transitionStart', planId: 'album', clock: frames, late: false },
    ]);
    expect(events.filter(e => e.type === 'transitionEnd')).toHaveLength(1);
    expect(events.some(e => e.type === 'fallback' || e.type === 'ended' || e.type === 'underrun')).toBe(false);
    expect(audible).toBe(true);
  },
);

it('still reports EOF when B is unavailable at an aligned gapless boundary', () => {
  const { events, audible } = render(16384, 128, false);
  expect(events.filter(e => e.type === 'ended')).toEqual([{ type: 'ended', deck: 0, token: 'A' }]);
  expect(events.some(e => e.type === 'fallback' && e.reason === 'a_ended_before_transition')).toBe(true);
  expect(audible).toBe(false);
});

it('does not defer EOF for a trigger past the decoded end', () => {
  const { events, audible } = render(16384, 128, true, 16385);
  expect(events.filter(e => e.type === 'ended')).toEqual([{ type: 'ended', deck: 0, token: 'A' }]);
  expect(events.some(e => e.type === 'transitionStart')).toBe(false);
  expect(audible).toBe(false);
});
