import TrackPlayer from '@rntp/player';

let setupStarted = false;

/** Register the process-scoped playback runtime before AppRegistry starts the UI. */
export function registerPlaybackService() {
  TrackPlayer.registerPlaybackSession(() => {
    if (setupStarted) return;
    setupStarted = true;
    TrackPlayer.setupPlayer({
      contentType: 'music',
      // V5 replaces V4's autoHandleInterruptions option with audioMixing.
      // 'mix' does not request Android audio focus, so playback is not
      // automatically paused/resumed for other audio interruptions.
      audioMixing: 'mix',
      android: { wakeMode: 'local', taskRemovedBehavior: 'continue' },
    });
  });
}
