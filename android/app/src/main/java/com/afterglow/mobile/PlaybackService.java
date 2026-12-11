package com.afterglow.mobile;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.drawable.Icon;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;

import org.json.JSONObject;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Keeps the WebView audio pipeline alive while the screen is off and exposes the
 * current track to the lock screen, notification shade and Bluetooth controls.
 *
 * Audio is still decoded by the WebView (so the two-deck crossfade and the
 * reactive visualiser keep working). This service owns the process lifecycle:
 * a mediaPlayback foreground service prevents the app from being frozen, and a
 * partial wake lock plus Wi-Fi lock keep the stream fed when the display sleeps.
 */
public class PlaybackService extends Service {
    public interface Listener {
        void onMediaCommand(String command, long value);
    }

    private static final String TAG = "AfterGlow";
    private static final String CHANNEL_ID = "afterglow-playback";
    private static final int NOTIFICATION_ID = 4107;
    private static final String ACTION_UPDATE = "com.afterglow.mobile.UPDATE";
    private static final String ACTION_PLAY_PAUSE = "com.afterglow.mobile.PLAY_PAUSE";
    private static final String ACTION_PREVIOUS = "com.afterglow.mobile.PREVIOUS";
    private static final String ACTION_NEXT = "com.afterglow.mobile.NEXT";
    private static final String ACTION_STOP = "com.afterglow.mobile.STOP";

    private static volatile PlaybackService running;
    private static volatile Listener listener;
    private static volatile String lastState = "";

    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService artwork = Executors.newSingleThreadExecutor();
    private MediaSession session;
    private NotificationManager notifications;
    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;

    private boolean foreground;
    private boolean playing;
    private boolean hasTrack;
    private String trackId = "";
    private String title = "";
    private String artist = "";
    private String artworkUrl = "";
    private String loadedArtworkUrl = "";
    private Bitmap largeIcon;
    private long position;
    private long duration;
    private boolean canNext;
    private boolean canPrevious;

    public static void setListener(Listener value) {
        listener = value;
    }

    /** True when the native shell can own background playback on this device. */
    public static boolean available() {
        return true;
    }

    public static boolean isRunning() {
        return running != null;
    }

    /** Called when the Activity leaves for good, so audio does not outlive it. */
    public static void shutdown() {
        PlaybackService service = running;
        if (service == null) return;
        service.main.post(() -> {
            service.releaseLocks();
            service.stopForegroundCompat();
            service.stopSelf();
        });
    }

    public static void update(Context context, JSONObject state) {
        if (state == null) return;
        lastState = state.toString();
        PlaybackService service = running;
        if (service != null) {
            service.main.post(() -> service.applyState(state));
            return;
        }
        // Nothing to display: never start a foreground service just to stop it.
        if (state.optString("id", "").isEmpty()) return;
        Intent intent = new Intent(context, PlaybackService.class).setAction(ACTION_UPDATE);
        try {
            if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent);
            else context.startService(intent);
        } catch (Exception error) {
            // Android 12+ can reject a foreground-service start from the
            // background. Playback is still audible in the Activity; the next
            // foreground update will attach the service.
            Log.w(TAG, "Could not start the playback service", error);
        }
    }

    @Override public void onCreate() {
        super.onCreate();
        running = this;
        notifications = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        createChannel();
        session = new MediaSession(this, "AfterGlow");
        session.setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS
            | MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS);
        session.setSessionActivity(launchIntent());
        session.setCallback(new MediaSession.Callback() {
            @Override public void onPlay() { dispatch("play", 0); }
            @Override public void onPause() { dispatch("pause", 0); }
            @Override public void onStop() { dispatch("stop", 0); }
            @Override public void onSkipToNext() { dispatch("next", 0); }
            @Override public void onSkipToPrevious() { dispatch("previous", 0); }
            @Override public void onSeekTo(long value) { dispatch("seek", value); }
        });
        session.setActive(true);

        PowerManager power = (PowerManager) getSystemService(POWER_SERVICE);
        wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "AfterGlow:Playback");
        wakeLock.setReferenceCounted(false);
        WifiManager wifi = (WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE);
        if (wifi != null) {
            wifiLock = wifi.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "AfterGlow:Stream");
            wifiLock.setReferenceCounted(false);
        }
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_STOP.equals(action)) {
            dispatch("stop", 0);
            releaseLocks();
            stopForegroundCompat();
            stopSelf();
            return START_NOT_STICKY;
        }
        if (ACTION_PLAY_PAUSE.equals(action)) dispatch("toggle", 0);
        else if (ACTION_PREVIOUS.equals(action)) dispatch("previous", 0);
        else if (ACTION_NEXT.equals(action)) dispatch("next", 0);

        String state = lastState;
        if (!state.isEmpty()) {
            try { applyState(new JSONObject(state)); }
            catch (Exception error) { Log.w(TAG, "Ignoring malformed playback state", error); }
        }
        return START_NOT_STICKY;
    }

    @Override public void onDestroy() {
        releaseLocks();
        if (session != null) {
            session.setActive(false);
            session.release();
            session = null;
        }
        artwork.shutdownNow();
        if (running == this) running = null;
        foreground = false;
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) {
        return null;
    }

    private void applyState(JSONObject state) {
        String nextId = state.optString("id", "");
        String nextTitle = state.optString("title", "");
        String nextArtist = state.optString("artist", "");
        String nextArtwork = state.optString("artwork", "");
        boolean nextPlaying = state.optBoolean("playing", false);
        long nextPosition = Math.max(0, Math.round(state.optDouble("position", 0) * 1000));
        long nextDuration = Math.max(0, Math.round(state.optDouble("duration", 0) * 1000));
        boolean nextCanNext = state.optBoolean("canNext", false);
        boolean nextCanPrevious = state.optBoolean("canPrev", false);

        if (nextId.isEmpty()) {
            releaseLocks();
            stopForegroundCompat();
            stopSelf();
            return;
        }

        boolean rebuild = !foreground
            || !nextId.equals(trackId)
            || !nextTitle.equals(title)
            || !nextArtist.equals(artist)
            || nextPlaying != playing
            || !nextArtwork.equals(artworkUrl)
            || nextCanNext != canNext
            || nextCanPrevious != canPrevious;

        boolean artworkChanged = !nextArtwork.equals(artworkUrl);
        trackId = nextId;
        title = nextTitle;
        artist = nextArtist;
        artworkUrl = nextArtwork;
        playing = nextPlaying;
        position = nextPosition;
        duration = nextDuration;
        canNext = nextCanNext;
        canPrevious = nextCanPrevious;
        hasTrack = true;
        // Drop the previous cover before the new session metadata is written so
        // a new track never flashes the old album art.
        if (artworkChanged) { largeIcon = null; loadedArtworkUrl = ""; }

        loadArtwork(nextArtwork);
        updateSession(rebuild);
        updateLocks(playing);

        if (!foreground) {
            Notification notification = buildNotification();
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
            foreground = true;
        } else if (rebuild) {
            notifications.notify(NOTIFICATION_ID, buildNotification());
        }
    }

    private void updateSession(boolean metadataChanged) {
        if (session == null) return;
        if (metadataChanged) {
            MediaMetadata.Builder meta = new MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE, title)
                .putString(MediaMetadata.METADATA_KEY_ARTIST, artist)
                .putString(MediaMetadata.METADATA_KEY_ALBUM, "Afterglow")
                .putLong(MediaMetadata.METADATA_KEY_DURATION, duration);
            if (largeIcon != null) meta.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, largeIcon);
            session.setMetadata(meta.build());
        }
        long actions = PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE
            | PlaybackState.ACTION_PLAY_PAUSE | PlaybackState.ACTION_SEEK_TO
            | PlaybackState.ACTION_STOP;
        if (canNext) actions |= PlaybackState.ACTION_SKIP_TO_NEXT;
        if (canPrevious) actions |= PlaybackState.ACTION_SKIP_TO_PREVIOUS;
        int state = playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED;
        session.setPlaybackState(new PlaybackState.Builder()
            .setActions(actions)
            .setState(state, position, playing ? 1f : 0f, SystemClock.elapsedRealtime())
            .setBufferedPosition(duration)
            .build());
    }

    private void updateLocks(boolean active) {
        try {
            if (active) {
                if (!wakeLock.isHeld()) wakeLock.acquire();
                if (wifiLock != null && !wifiLock.isHeld()) wifiLock.acquire();
            } else {
                releaseLocks();
            }
        } catch (Exception error) {
            Log.w(TAG, "Could not update playback wake locks", error);
        }
    }

    private void releaseLocks() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
            if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
        } catch (Exception ignored) { }
    }

    private void loadArtwork(String url) {
        if (url == null || url.isEmpty() || url.equals(loadedArtworkUrl)) return;
        loadedArtworkUrl = url;
        largeIcon = null;
        artwork.execute(() -> {
            Bitmap bitmap = null;
            HttpURLConnection connection = null;
            try {
                connection = (HttpURLConnection) new URL(url).openConnection();
                connection.setConnectTimeout(5000);
                connection.setReadTimeout(5000);
                connection.setRequestProperty("User-Agent", "Mozilla/5.0");
                try (InputStream input = connection.getInputStream()) {
                    bitmap = BitmapFactory.decodeStream(input);
                }
            } catch (Exception ignored) {
                // Artwork is optional; the notification still has text.
            } finally {
                if (connection != null) connection.disconnect();
            }
            Bitmap decoded = bitmap;
            main.post(() -> {
                if (!url.equals(artworkUrl)) return;
                largeIcon = decoded;
                if (session != null && hasTrack) {
                    MediaMetadata.Builder meta = new MediaMetadata.Builder()
                        .putString(MediaMetadata.METADATA_KEY_TITLE, title)
                        .putString(MediaMetadata.METADATA_KEY_ARTIST, artist)
                        .putString(MediaMetadata.METADATA_KEY_ALBUM, "Afterglow")
                        .putLong(MediaMetadata.METADATA_KEY_DURATION, duration);
                    if (decoded != null) meta.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, decoded);
                    session.setMetadata(meta.build());
                }
                if (foreground) notifications.notify(NOTIFICATION_ID, buildNotification());
            });
        });
    }

    private Notification buildNotification() {
        PendingIntent open = launchIntent();
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26
            ? new Notification.Builder(this, CHANNEL_ID)
            : new Notification.Builder(this);
        builder.setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title.isEmpty() ? "Afterglow" : title)
            .setContentText(artist.isEmpty() ? "Now playing" : artist)
            .setContentIntent(open)
            .setDeleteIntent(serviceIntent(ACTION_STOP))
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setCategory(Notification.CATEGORY_TRANSPORT)
            .setShowWhen(false)
            .setOnlyAlertOnce(true)
            .setOngoing(playing)
            .setStyle(new Notification.MediaStyle()
                .setMediaSession(session.getSessionToken())
                .setShowActionsInCompactView(0, 1, 2));
        builder.addAction(new Notification.Action.Builder(
            Icon.createWithResource(this, R.drawable.ic_previous), "Previous", serviceIntent(ACTION_PREVIOUS)).build());
        builder.addAction(new Notification.Action.Builder(
            Icon.createWithResource(this, playing ? R.drawable.ic_pause : R.drawable.ic_play),
            playing ? "Pause" : "Play", serviceIntent(ACTION_PLAY_PAUSE)).build());
        builder.addAction(new Notification.Action.Builder(
            Icon.createWithResource(this, R.drawable.ic_next), "Next", serviceIntent(ACTION_NEXT)).build());
        builder.addAction(new Notification.Action.Builder(
            Icon.createWithResource(this, R.drawable.ic_stop), "Stop", serviceIntent(ACTION_STOP)).build());
        if (largeIcon != null) builder.setLargeIcon(largeIcon);
        if (Build.VERSION.SDK_INT >= 31) builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        return builder.build();
    }

    private PendingIntent launchIntent() {
        Intent intent = new Intent(this, MainActivity.class)
            .setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getActivity(this, 0, intent, flags);
    }

    private PendingIntent serviceIntent(String action) {
        Intent intent = new Intent(this, PlaybackService.class).setAction(action);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getService(this, action.hashCode(), intent, flags);
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationChannel channel = new NotificationChannel(CHANNEL_ID, "Playback",
            NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("Playback controls for Afterglow");
        channel.setShowBadge(false);
        channel.setSound(null, null);
        channel.enableVibration(false);
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        notifications.createNotificationChannel(channel);
    }

    private void stopForegroundCompat() {
        if (!foreground) return;
        if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE);
        else stopForeground(true);
        foreground = false;
    }

    private void dispatch(String command, long value) {
        Listener target = listener;
        if (target == null) return;
        main.post(() -> {
            Listener active = listener;
            if (active != null) active.onMediaCommand(command, value);
        });
    }
}
