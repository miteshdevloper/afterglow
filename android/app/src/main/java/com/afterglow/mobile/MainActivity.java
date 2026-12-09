package com.afterglow.mobile;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.SystemClock;
import android.util.Log;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.ValueCallback;
import android.widget.TextView;

import com.chaquo.python.Python;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.Executors;

public class MainActivity extends Activity {
    private static final int PICK_AUDIO = 19;
    private WebView web;
    private ValueCallback<Uri[]> pendingFiles;
    private String origin;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setStatusBarColor(Color.rgb(18, 15, 27));
        getWindow().setNavigationBarColor(Color.rgb(18, 15, 27));
        TextView loading = new TextView(this);
        loading.setText("Starting After Glow…");
        loading.setTextColor(Color.WHITE);
        loading.setBackgroundColor(Color.rgb(18, 15, 27));
        loading.setGravity(17);
        setContentView(loading);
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
                runOnUiThread(() -> loading.setText("Could not start After Glow:\n" + error.getMessage()));
            }
        });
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
        web.setBackgroundColor(Color.rgb(18, 15, 27));
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        // Required for the user's SAF-selected audio files in the HTML file picker.
        settings.setAllowContentAccess(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setMediaPlaybackRequiresUserGesture(false);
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
        setContentView(web);
        web.loadUrl(origin + "/");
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

    @Override public void onBackPressed() {
        if (web != null && web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    @Override protected void onDestroy() {
        if (pendingFiles != null) { pendingFiles.onReceiveValue(null); pendingFiles = null; }
        if (web != null) { web.destroy(); web = null; }
        super.onDestroy();
    }
}
