export class SuperChatSound {
  private context: AudioContext | undefined;
  private nextStart = 0;

  // Open during the Connect gesture so the WebView can play later without a click.
  open(): void {
    try {
      this.context = new AudioContext();
      if (this.context.state === "suspended") void this.context.resume().catch(() => undefined);
    } catch {
      // Chat and speech still work when audio output is unavailable.
    }
  }

  play(): void {
    const context = this.context;
    if (!context) return;
    try {
      if (context.state === "suspended") void context.resume().catch(() => undefined);
      // Separate the chimes when several Super Chats arrive in the same snapshot.
      const start = Math.max(context.currentTime, this.nextStart);
      const tone = context.createOscillator();
      const volume = context.createGain();
      tone.frequency.setValueAtTime(880, start);
      tone.frequency.setValueAtTime(1175, start + 0.08);
      volume.gain.setValueAtTime(0, start);
      volume.gain.linearRampToValueAtTime(0.12, start + 0.008);
      volume.gain.exponentialRampToValueAtTime(0.001, start + 0.22);
      tone.connect(volume);
      volume.connect(context.destination);
      tone.start(start);
      tone.stop(start + 0.23);
      this.nextStart = start + 0.28;
    } catch {
      // A failed chime must not invalidate the chat connection.
    }
  }

  close(): void {
    void this.context?.close().catch(() => undefined);
    this.context = undefined;
    this.nextStart = 0;
  }
}
