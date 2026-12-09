import { AudibleMotion, audibleDelay } from './audible-motion.ts';
import { controller } from '../store/app.ts';

export class BackdropMotion extends AudibleMotion {
  private readonly bins = new Float32Array(1024);
  private readonly waveform = new Float32Array(2048);
  private lastSignal = 0;

  sample(now: number, dt: number): void {
    const analyser = controller.analyser;
    if (analyser && controller.state.status === 'playing') {
      this.lastSignal = now;
      analyser.getFloatFrequencyData(this.bins);
      analyser.getFloatTimeDomainData(this.waveform);
      this.update(this.bins, this.waveform, analyser.context.sampleRate, analyser.fftSize, dt, now / 1000, audibleDelay(analyser.context, now));
    } else {
      this.update(null, null, 48000, 2048, dt, now / 1000, 0);
      // A stuttering compositor can render too few decay frames before the idle loop stops.
      if (now - this.lastSignal > 650) {
        this.bass = this.mid = this.high = this.kick = this.level = 0;
        this.bands.fill(0);
      }
    }
  }

  pulse(reaction: number): number {
    return Math.min(1, (this.kick * .78 + this.bass * .42 + this.level * .16) * reaction);
  }
}
