/**
 * @format
 */

import { AppRegistry } from 'react-native';
import App from './App';
import { name as appName } from './app.json';
import { registerPlaybackService } from './src/services/PlaybackService';

registerPlaybackService();
AppRegistry.registerComponent(appName, () => App);
