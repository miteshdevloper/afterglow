package com.afterglow.mobile;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.Log;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.animation.DecelerateInterpolator;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.ValueCallback;
import android.widget.FrameLayout;
import android.widget.TextView;

import com.chaquo.python.Python;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.Executors;

public class MainActivity extends Activity implements PlaybackService.Listener {
    private static final int PICK_AUDIO = 19;
    private static final int NOTIFICATIONS = 23;
    private WebView web;
    private FrameLayout shell;
    private ValueCallback<Uri[]> pendingFiles;
    private String origin;
    private TextView loadingText;
    private Object backCallback;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        setContentView(R.layout.activity_loading);
        configureWindow();
        registerBackCallback();
        loadingText = findViewById(R.id.loading_message);
        animateSplash();
        PlaybackService.setListener(this);
        requestNotificationPermission();
        Executors.newSingleThreadExecutor().execute(() -> {
            try {
                long started = SystemClock.elapsedRealtime();
                File webDir = new File(getFilesDir(), "web");
                installAssets(webDir);
                long assetsReady = SystemClock.elapsedRealtime();
                File audio = getExternalFilesDir("Music");
                if (audio == null) audio = new File(getFilesDir(), "Music");
                if (!audio.exists() && !audio.mkdirs()) throw new IllegalStateException("Cannot create music directory");
                int port = Python.getInstance().getModule("afterglow_server")
                    .callAttr("start", webDir.getAbsolutePath(), audio.getAbsolutePath(),
                        getFilesDir().getAbsolutePath(),
                        new File(getApplicationInfo().nativeLibraryDir, "libqjs.so").getAbsolutePath()).toInt();
                Log.i("AfterGlow", "Startup assets=" + (assetsReady - started)
                    + "ms backend=" + (SystemClock.elapsedRealtime() - assetsReady) + "ms");
                origin = "http://127.0.0.1:" + port;
                runOnUiThread(this::showWeb);
            } catch (Exception error) {
                Log.e("AfterGlow", "Startup failed", error);
                runOnUiThread(() -> {
                    if (loadingText != null) {
                        loadingText.setText("Could not start After Glow:\n" + error.getMessage());
                        loadingText.setVisibility(View.VISIBLE);
                    }
                });
            }
        });
    }

    private void animateSplash() {
        // The two letterforms part without delaying backend initialization or navigation.
        // Android's Remove animations setting sets this scale to zero.
        if (Settings.Global.getFloat(getContentResolver(),
                Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f) return;
        View left = findViewById(R.id.splash_left);
        View right = findViewById(R.id.splash_right);
        float density = getResources().getDisplayMetrics().density;
        left.setTranslationX(12f * density);
        right.setTranslationX(-12f * density);
        left.animate().translationX(-4f * density).setDuration(480)
            .setInterpolator(new DecelerateInterpolator()).start();
        right.animate().translationX(4f * density).setDuration(480)
            .setInterpolator(new DecelerateInterpolator()).start();
    }

    private void configureWindow() {
        // Let the page reach the screen edges; the WebView applies the system
        // bar and cutout insets as padding so nothing hides under a bar.
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            WindowInsetsController controller = getWindow().getDecorView().getWindowInsetsController();
            if (controller != null) {
                controller.setSystemBarsAppearance(0,
                    WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                        | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS);
            }
        } else {
            getWindow().getDecorView().setSystemUiVisibility(
                View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
        }
        getWindow().setStatusBarColor(Color.TRANSPARENT);
        getWindow().setNavigationBarColor(Color.TRANSPARENT);
    }

    /**
     * Android 15 apps target the predictive back gesture, which no longer calls
     * onBackPressed. Register the platform callback so back still closes the
     * page's own sheet before it leaves the app.
     */
    private void registerBackCallback() {
        if (Build.VERSION.SDK_INT < 33) return;
        android.window.OnBackInvokedCallback callback = this::handleBack;
        getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
            android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, callback);
        backCallback = callback;
    }

    private void requestNotificationPermission() {
        if (Build.VERSION.SDK_INT < 33) return;
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return;
        requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, NOTIFICATIONS);
    }

    private void installAssets(File directory) throws Exception {
        // The UI changes only when the APK changes. Do not extract it on every
        // launch: on slower phones repeated unpacking makes startup noticeably lag.
        // These paths are app resources only; never touch Music or playlists here.
        File staging = new File(getFilesDir(), ".web-staging");
        File previous = new File(getFilesDir(), ".web-previous");
        if (!directory.exists() && previous.exists() && !previous.renameTo(directory))
            throw new IllegalStateException("Cannot restore the previous UI");
        String revision = Long.toString(getPackageManager().getPackageInfo(getPackageName(), 0).lastUpdateTime);
        File marker = new File(directory, ".afterglow-build");
        if (directory.isDirectory() && marker.isFile()) {
            try (InputStream input = new java.io.FileInputStream(marker)) {
                byte[] bytes = new byte[32];
                int length = input.read(bytes);
                if (length > 0 && revision.equals(new String(bytes, 0, length, StandardCharsets.UTF_8))) return;
            }
        }
        String[] entries = getAssets().list("web");
        if (entries == null || entries.length == 0) throw new IllegalStateException("No bundled web UI; run the Android build script");
        deleteTree(staging);
        if (!staging.mkdirs()) throw new IllegalStateException("Cannot create UI staging directory");
        copyAsset("web", staging);
        try (FileOutputStream output = new FileOutputStream(new File(staging, ".afterglow-build"))) {
            output.write(revision.getBytes(StandardCharsets.UTF_8));
        }
        deleteTree(previous);
        if (directory.exists() && !directory.renameTo(previous))
            throw new IllegalStateException("Cannot back up the previous UI");
        if (!staging.renameTo(directory)) {
            if (previous.exists() && !previous.renameTo(directory))
                throw new IllegalStateException("Cannot restore the previous UI");
            throw new IllegalStateException("Cannot install the new UI");
        }
        deleteTree(previous);
    }

    private void deleteTree(File file) throws Exception {
        if (!file.exists()) return;
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children == null) throw new IllegalStateException("Cannot inspect " + file);
            for (File child : children) deleteTree(child);
        }
        if (!file.delete()) throw new IllegalStateException("Cannot remove " + file);
    }

    private void copyAsset(String source, File destination) throws Exception {
        String[] children = getAssets().list(source);
        if (children != null && children.length > 0) {
            if (!destination.exists() && !destination.mkdirs()) throw new IllegalStateException("Cannot create " + destination);
            for (String child : children) copyAsset(source + "/" + child, new File(destination, child));
        } else {
            try (InputStream input = getAssets().open(source);
                 FileOutputStream output = new FileOutputStream(destination)) {
                byte[] bytes = new byte[16384];
                int count;
                while ((count = input.read(bytes)) != -1) output.write(bytes, 0, count);
            }
        }
    }

    private void showWeb() {
        web = new WebView(this);
        web.setBackgroundColor(Color.rgb(16, 16, 21));
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);
        web.setVerticalScrollBarEnabled(false);
        web.setHorizontalScrollBarEnabled(false);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        // Required for the user's SAF-selected audio files in the HTML file picker.
        settings.setAllowContentAccess(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        web.addJavascriptInterface(new NativeBridge(), "AfterGlowNative");
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (origin.equals(uri.getScheme() + "://" + uri.getAuthority())) return false;
                if ("https".equals(uri.getScheme())) {
                    try { startActivity(new Intent(Intent.ACTION_VIEW, uri)); } catch (Exception ignored) {}
                }
                return true;
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (pendingFiles != null) pendingFiles.onReceiveValue(null);
                pendingFiles = callback;
                Intent picker = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                picker.addCategory(Intent.CATEGORY_OPENABLE);
                picker.setType("audio/*");
                picker.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                try { startActivityForResult(picker, PICK_AUDIO); }
                catch (Exception error) { pendingFiles.onReceiveValue(null); pendingFiles = null; }
                return true;
            }
        });
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);
        // A WebView paints its page over its whole view, ignoring its own
        // padding, so the window insets have to be carried by a parent frame.
        // Otherwise the page runs under the status bar and the 3-button
        // navigation bar, which is exactly how it collided before.
        FrameLayout frame = new FrameLayout(this);
        frame.setBackgroundColor(Color.rgb(16, 16, 21));
        frame.addView(web, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        frame.setOnApplyWindowInsetsListener((view, insets) -> {
            applyInsets(insets);
            return insets;
        });
        shell = frame;
        setContentView(frame);
        // The WebView is attached after the loading layout, so an immediate
        // requestApplyInsets() can run before it has a window and be dropped.
        // Apply the current insets now and again once it is attached.
        WindowInsets known = frame.getRootWindowInsets();
        if (known != null) applyInsets(known);
        frame.post(() -> {
            if (frame.getParent() == null) return;
            WindowInsets current = frame.getRootWindowInsets();
            if (current != null) applyInsets(current);
            frame.requestApplyInsets();
        });
        web.setAlpha(0f);
        web.animate().alpha(1f).setDuration(180).start();
        web.loadUrl(origin + "/");
    }

    /** Pad the page for the status bar, cutout, navigation bar and keyboard. */
    private void applyInsets(WindowInsets insets) {
        View frame = shell;
        if (frame == null) return;
        int top, bottom, left, right;
        if (Build.VERSION.SDK_INT >= 30) {
            android.graphics.Insets bars = insets.getInsets(
                WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
            top = bars.top;
            bottom = bars.bottom;
            left = bars.left;
            right = bars.right;
        } else {
            top = insets.getSystemWindowInsetTop();
            bottom = insets.getSystemWindowInsetBottom();
            left = insets.getSystemWindowInsetLeft();
            right = insets.getSystemWindowInsetRight();
        }
        if (left == frame.getPaddingLeft() && top == frame.getPaddingTop()
            && right == frame.getPaddingRight() && bottom == frame.getPaddingBottom()) return;
        frame.setPadding(left, top, right, bottom);
        Log.i("AfterGlow", "Insets l=" + left + " t=" + top + " r=" + right + " b=" + bottom);
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != PICK_AUDIO || pendingFiles == null) return;
        Uri[] selected = null;
        if (resultCode == RESULT_OK && data != null) {
            if (data.getClipData() != null) {
                int count = data.getClipData().getItemCount();
                selected = new Uri[count];
                for (int i = 0; i < count; i++) selected[i] = data.getClipData().getItemAt(i).getUri();
            } else if (data.getData() != null) selected = new Uri[] { data.getData() };
        }
        pendingFiles.onReceiveValue(selected);
        pendingFiles = null;
    }

    /**
     * Native media controls arrive here. The WebView remains the owner of the
     * queue and the audio elements, so commands are forwarded into the page.
     */
    @Override public void onMediaCommand(String command, long value) {
        if (web == null) return;
        String script = "window.__afterglowNative&&window.__afterglowNative.command("
            + JSONObject.quote(command) + "," + value + ")";
        web.evaluateJavascript(script, null);
    }

    private class NativeBridge {
        @JavascriptInterface public void update(String json) {
            try {
                PlaybackService.update(MainActivity.this, new JSONObject(json));
            } catch (Exception error) {
                Log.w("AfterGlow", "Ignoring malformed playback state", error);
            }
        }

        @JavascriptInterface public void haptic(String kind) {
            runOnUiThread(() -> {
                View target = web != null ? web : getWindow().getDecorView();
                target.performHapticFeedback(
                    "medium".equals(kind) ? HapticFeedbackConstants.LONG_PRESS : HapticFeedbackConstants.KEYBOARD_TAP);
            });
        }

        @JavascriptInterface public void keepAwake(boolean awake) {
            runOnUiThread(() -> {
                if (awake) getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getWindow().clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            });
        }
    }

    @Override public void onBackPressed() {
        // Legacy path used before Android 13 and by Android 13/14 when the
        // predictive-back callback is not active.
        handleBack();
    }

    /** Let the page close whichever sheet or player is open, else leave. */
    private void handleBack() {
        if (web == null) { finish(); return; }
        web.evaluateJavascript(
            "(function(){try{return !!(window.__afterglowBack&&window.__afterglowBack());}catch(e){return false;}})()",
            handled -> {
                if (!"true".equals(handled)) finish();
            });
    }

    // The WebView is deliberately not paused when the Activity stops: pausing it
    // suspends the HTML audio elements. PlaybackService keeps the process awake
    // while audio is playing, so lock-screen playback continues.
    @Override protected void onPause() { super.onPause(); }
    @Override protected void onResume() {
        super.onResume();
        if (shell != null) {
            WindowInsets insets = shell.getRootWindowInsets();
            if (insets != null) applyInsets(insets);
            shell.requestApplyInsets();
        }
    }

    @Override protected void onDestroy() {
        if (Build.VERSION.SDK_INT >= 33 && backCallback != null) {
            getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(
                (android.window.OnBackInvokedCallback) backCallback);
            backCallback = null;
        }
        PlaybackService.setListener(null);
        if (!isChangingConfigurations()) PlaybackService.shutdown();
        if (pendingFiles != null) { pendingFiles.onReceiveValue(null); pendingFiles = null; }
        if (web != null) { web.destroy(); web = null; }
        super.onDestroy();
    }
}
