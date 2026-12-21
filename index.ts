import '@/platform/diagnostics/diagnosticBootstrap';
import { registerRootComponent } from 'expo';
import App from './App';
import { holdNativeSplashUntilLayout } from '@/app/useAppStartupRuntime';
import { installMessageNotificationHandler } from '@/platform/notifications/notificationSystem';
import '@/app/notificationBackgroundTask';
import { registerNewTopicTask } from '@/platform/android/newTopicBackground';

holdNativeSplashUntilLayout();
registerNewTopicTask();
installMessageNotificationHandler();
registerRootComponent(App);
