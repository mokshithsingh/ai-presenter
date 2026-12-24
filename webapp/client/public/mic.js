// Hands the microphone's sound to the page in blocks. Runs on the browser's audio thread.
const BLOCK = 4096;

class Mic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Float32Array(BLOCK);
    this.filled = 0;
    // The page asks for what is left when the button is let go.
    this.port.onmessage = () => { this.hand(); this.port.postMessage('end'); };
  }

  hand() {
    if (this.filled) this.port.postMessage(this.block.slice(0, this.filled));
    this.filled = 0;
  }

  process([input]) {
    const sound = input[0];
    if (sound) {
      if (this.filled + sound.length > BLOCK) this.hand();
      this.block.set(sound, this.filled);
      this.filled += sound.length;
    }
    return true;
  }
}

registerProcessor('mic', Mic);
