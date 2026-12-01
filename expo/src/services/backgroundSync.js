import * as BackgroundTask from 'expo-background-task';
import * as TaskManager from 'expo-task-manager';
import { isRunningInExpoGo } from 'expo';
import { getStoredAuthScope, initBaseUrl } from './httpClient';
import { counts, flush } from './outbox';

export const BACKGROUND_SYNC_TASK = 'eztrack-background-sync';
export const BACKGROUND_SYNC_MIN_INTERVAL_MINUTES = 15;

// Must be defined at module top level so headless background launches have it ready.
TaskManager.defineTask(BACKGROUND_SYNC_TASK, async () => {
  try {
    const scope = await getStoredAuthScope();
    if (!scope) {
      return BackgroundTask.BackgroundTaskResult.Success;
    }

    const outboxCounts = await counts(scope);
    const pendingTotal =
      (outboxCounts?.pending || 0) + (outboxCounts?.syncing || 0);
    if (pendingTotal === 0) {
      return BackgroundTask.BackgroundTaskResult.Success;
    }

    await initBaseUrl();
    await flush(scope, { ignoreBackoff: false, quiet: true });
    return BackgroundTask.BackgroundTaskResult.Success;
  } catch (err) {
    console.warn('Background sync failed:', err?.message || 'unknown error');
    return BackgroundTask.BackgroundTaskResult.Failed;
  }
});

const isBackgroundTaskAvailable = async () => {
  try {
    const status = await BackgroundTask.getStatusAsync();
    if (status !== BackgroundTask.BackgroundTaskStatus.Available) {
      return false;
    }
    return await TaskManager.isAvailableAsync();
  } catch (_) {
    return false;
  }
};

export const registerBackgroundSync = async () => {
  try {
    const available = await isBackgroundTaskAvailable();
    if (!available) {
      return false;
    }

    const alreadyRegistered = await TaskManager.isTaskRegisteredAsync(
      BACKGROUND_SYNC_TASK
    );
    if (alreadyRegistered) {
      return true;
    }

    await BackgroundTask.registerTaskAsync(BACKGROUND_SYNC_TASK, {
      minimumInterval: BACKGROUND_SYNC_MIN_INTERVAL_MINUTES,
    });
    return true;
  } catch (_) {
    return false;
  }
};

export const unregisterBackgroundSync = async () => {
  try {
    const available = await isBackgroundTaskAvailable();
    if (!available) {
      return false;
    }

    const isRegistered = await TaskManager.isTaskRegisteredAsync(
      BACKGROUND_SYNC_TASK
    );
    if (!isRegistered) {
      return true;
    }

    await BackgroundTask.unregisterTaskAsync(BACKGROUND_SYNC_TASK);
    return true;
  } catch (_) {
    return false;
  }
};

export const getBackgroundSyncStatus = async () => {
  try {
    if (isRunningInExpoGo()) {
      return {
        available: false,
        registered: false,
        inExpoGo: true,
        label: 'Background sync: unavailable in Expo Go',
      };
    }

    const status = await BackgroundTask.getStatusAsync();
    if (status !== BackgroundTask.BackgroundTaskStatus.Available) {
      return {
        available: false,
        registered: false,
        inExpoGo: false,
        label: 'Background sync: unavailable',
      };
    }

    const registered = await TaskManager.isTaskRegisteredAsync(
      BACKGROUND_SYNC_TASK
    );
    return {
      available: true,
      registered,
      inExpoGo: false,
      label: registered
        ? `Background sync: on (about every ${BACKGROUND_SYNC_MIN_INTERVAL_MINUTES} min)`
        : 'Background sync: off',
    };
  } catch (_) {
    return {
      available: false,
      registered: false,
      inExpoGo: false,
      label: 'Background sync: unavailable',
    };
  }
};

export const triggerBackgroundSyncForTesting = async () => {
  if (!__DEV__) {
    return false;
  }
  try {
    const available = await isBackgroundTaskAvailable();
    if (!available) {
      return false;
    }
    return await BackgroundTask.triggerTaskWorkerForTestingAsync();
  } catch (_) {
    return false;
  }
};
