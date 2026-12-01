package app.cristal.player;

import android.Manifest;
import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.ContentUris;
import android.content.Context;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.AudioManager;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.IBinder;
import android.os.PowerManager;
import android.os.SystemClock;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.content.ClipData;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowInsets;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;

import org.json.JSONArray;
import org.json.JSONObject;

public class MainActivity extends Activity {
    // Dirección interna: se responde con los archivos del APK, nunca sale a la red
    private static final String HOST = "appassets.androidplatform.net";
    private static final int ELEGIR = 1;
    private static final int PERMISOS = 2;
    private static final int GUARDAR = 3;
    private String respaldoPendiente;
    private byte[] imagenPendiente;
    private static MainActivity actual;
    // Datos de la canción que se muestran en la notificación
    private static String titulo = "", artista = "", album = "";
    private static boolean sonando;
    private static long posicion, duracion;
    private static Bitmap caratula;
    private WebView web;
    private ValueCallback<Uri[]> respuesta;

    @Override
    protected void onCreate(Bundle estado) {
        super.onCreate(estado);
        web = new WebView(this);
        web.setBackgroundColor(Color.rgb(10, 10, 10));

        FrameLayout raiz = new FrameLayout(this);
        raiz.setBackgroundColor(Color.rgb(10, 10, 10));
        raiz.addView(web);
        // Evita que la interfaz quede debajo de las barras del sistema
        raiz.setOnApplyWindowInsetsListener((v, insets) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                Insets i = insets.getInsets(WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                v.setPadding(i.left, i.top, i.right, i.bottom);
                return WindowInsets.CONSUMED;
            }
            v.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                    insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            return insets.consumeSystemWindowInsets();
        });
        setContentView(raiz);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(false);

        actual = this;
        web.addJavascriptInterface(new Puente(), "Android");
        if (Build.VERSION.SDK_INT >= 26) {
            web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        }

        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) {
                Uri u = r.getUrl();
                if (!HOST.equals(u.getHost())) return null;
                String ruta = u.getPath() == null ? "" : u.getPath().substring(1);
                if (ruta.isEmpty()) ruta = "index.html";
                if (ruta.startsWith("media/")) return musica(u);
                String tipo = ruta.endsWith(".html") ? "text/html"
                        : ruta.endsWith(".css") ? "text/css"
                        : ruta.endsWith(".js") ? "text/javascript"
                        : ruta.endsWith(".png") ? "image/png" : "application/octet-stream";
                try {
                    return new WebResourceResponse(tipo, "utf-8", getAssets().open(ruta));
                } catch (IOException e) {
                    return new WebResourceResponse("text/plain", "utf-8", 404, "No encontrado",
                            null, new ByteArrayInputStream(new byte[0]));
                }
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                return !HOST.equals(r.getUrl().getHost());
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams p) {
                if (respuesta != null) respuesta.onReceiveValue(null);
                respuesta = cb;
                // */* porque muchos teléfonos no reconocen el tipo de los .flac
                Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT)
                        .addCategory(Intent.CATEGORY_OPENABLE)
                        .setType("*/*")
                        .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                try {
                    startActivityForResult(i, ELEGIR);
                } catch (Exception e) {
                    respuesta = null;
                    return false;
                }
                return true;
            }
        });

        web.loadUrl("https://" + HOST + "/index.html");
    }

    @Override
    protected void onActivityResult(int codigo, int resultado, Intent datos) {
        if (codigo == GUARDAR) {
            if (resultado == RESULT_OK && datos != null && datos.getData() != null
                    && (respaldoPendiente != null || imagenPendiente != null)) {
                boolean bien = false;
                try (java.io.OutputStream out = getContentResolver().openOutputStream(datos.getData())) {
                    out.write(imagenPendiente != null ? imagenPendiente
                            : respaldoPendiente.getBytes(java.nio.charset.StandardCharsets.UTF_8));
                    bien = true;
                } catch (Exception e) {
                    android.util.Log.w("Cristal", "No se guardó el respaldo", e);
                }
                js("respaldoGuardado(" + bien + ")");
            }
            respaldoPendiente = null;
            imagenPendiente = null;
            return;
        }
        if (codigo != ELEGIR || respuesta == null) return;
        Uri[] uris = null;
        if (resultado == RESULT_OK && datos != null) {
            ClipData varios = datos.getClipData();
            if (varios != null) {
                uris = new Uri[varios.getItemCount()];
                for (int i = 0; i < uris.length; i++) uris[i] = varios.getItemAt(i).getUri();
            } else if (datos.getData() != null) {
                uris = new Uri[] { datos.getData() };
            }
        }
        respuesta.onReceiveValue(uris);
        respuesta = null;
    }

    // Atrás: cierra el reproductor, vuelve a Inicio o minimiza sin detener la música
    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        web.evaluateJavascript("window.atras ? atras() : false",
                usado -> { if (!"true".equals(usado)) moveTaskToBack(true); });
    }

    private static String permisoAudio() {
        return Build.VERSION.SDK_INT >= 33 ? Manifest.permission.READ_MEDIA_AUDIO
                : Manifest.permission.READ_EXTERNAL_STORAGE;
    }

    private boolean concedido(String permiso) {
        return checkSelfPermission(permiso) == PackageManager.PERMISSION_GRANTED;
    }

    private void js(String codigo) {
        web.evaluateJavascript(codigo, null);
    }

    // Entrega a la página un archivo del teléfono, completo o solo un trozo (?ini=&len=)
    private WebResourceResponse musica(Uri u) {
        try {
            long id = Long.parseLong(u.getLastPathSegment());
            InputStream in = getContentResolver().openInputStream(ContentUris.withAppendedId(
                    MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, id));
            String ini = u.getQueryParameter("ini");
            if (ini == null) return new WebResourceResponse("audio/flac", null, in);
            try (InputStream f = in) {
                long falta = Long.parseLong(ini);
                while (falta > 0) {
                    long n = f.skip(falta);
                    if (n <= 0) break;
                    falta -= n;
                }
                byte[] datos = new byte[Integer.parseInt(u.getQueryParameter("len"))];
                int total = 0;
                while (total < datos.length) {
                    int n = f.read(datos, total, datos.length - total);
                    if (n < 0) break;
                    total += n;
                }
                return new WebResourceResponse("application/octet-stream", null,
                        new ByteArrayInputStream(datos, 0, total));
            }
        } catch (Exception e) {
            return new WebResourceResponse("text/plain", "utf-8", 404, "No encontrado",
                    null, new ByteArrayInputStream(new byte[0]));
        }
    }

    // Funciones que la página puede llamar como Android.algo()
    private class Puente {
        @JavascriptInterface
        public void pedirPermisos(boolean manual) {
            runOnUiThread(() -> {
                List<String> faltan = new ArrayList<>();
                if (!concedido(permisoAudio())) faltan.add(permisoAudio());
                if (Build.VERSION.SDK_INT >= 33 && !concedido(Manifest.permission.POST_NOTIFICATIONS)) {
                    faltan.add(Manifest.permission.POST_NOTIFICATIONS);
                }
                // Si ya se rechazó para siempre, Android no vuelve a preguntar: abrir Ajustes
                boolean preguntado = getPreferences(MODE_PRIVATE).getBoolean("preguntado", false);
                if (manual && preguntado && !concedido(permisoAudio())
                        && !shouldShowRequestPermissionRationale(permisoAudio())) {
                    startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                            Uri.parse("package:" + getPackageName())));
                } else if (!faltan.isEmpty()) {
                    getPreferences(MODE_PRIVATE).edit().putBoolean("preguntado", true).apply();
                    requestPermissions(faltan.toArray(new String[0]), PERMISOS);
                }
            });
        }

        // null significa "sin permiso"
        @JavascriptInterface
        public String listar() {
            if (!concedido(permisoAudio())) return null;
            // La carpeta se llama distinto según la versión de Android
            String carpeta = Build.VERSION.SDK_INT >= 29 ? "relative_path" : "_data";
            String[] columnas = { MediaStore.Audio.Media._ID, MediaStore.Audio.Media.DISPLAY_NAME,
                    MediaStore.Audio.Media.SIZE, MediaStore.Audio.Media.DURATION, carpeta };
            String nombre = MediaStore.Audio.Media.DISPLAY_NAME;
            // Sin tonos de llamada, alarmas ni avisos
            String filtro = "(" + nombre + " LIKE ? OR " + nombre + " LIKE ?) AND "
                    + MediaStore.Audio.Media.IS_RINGTONE + "=0 AND "
                    + MediaStore.Audio.Media.IS_ALARM + "=0 AND "
                    + MediaStore.Audio.Media.IS_NOTIFICATION + "=0";
            try (Cursor c = getContentResolver().query(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
                    columnas, filtro, new String[] { "%.flac", "%.mp3" }, null)) {
                if (c == null) return null;
                JSONArray lista = new JSONArray();
                while (c.moveToNext()) {
                    String ruta = c.getString(4) == null ? "" : c.getString(4);
                    if (Build.VERSION.SDK_INT < 29 && ruta.lastIndexOf('/') >= 0) {
                        ruta = ruta.substring(0, ruta.lastIndexOf('/') + 1);
                    }
                    lista.put(new JSONObject().put("id", c.getLong(0)).put("folder", ruta)
                            .put("name", c.getString(1)).put("size", c.getLong(2))
                            .put("duration", c.getLong(3)));
                }
                return lista.toString();
            } catch (Exception e) {
                return null;
            }
        }

        @JavascriptInterface
        public void caratula(String base64) {
            Bitmap b = null;
            if (!base64.isEmpty()) {
                byte[] d = Base64.decode(base64, Base64.DEFAULT);
                b = BitmapFactory.decodeByteArray(d, 0, d.length);
            }
            final Bitmap lista = b;
            runOnUiThread(() -> MainActivity.caratula = lista);
        }

        @JavascriptInterface
        public void estado(String t, String ar, String al, boolean play, double pos, double dur) {
            runOnUiThread(() -> {
                titulo = t;
                artista = ar;
                album = al;
                sonando = play;
                posicion = (long) pos;
                duracion = (long) dur;
                if (Servicio.activo != null) {
                    Servicio.activo.mostrar();
                } else if (play) {
                    Intent i = new Intent(MainActivity.this, Servicio.class);
                    try {
                        if (Build.VERSION.SDK_INT >= 26) startForegroundService(i);
                        else startService(i);
                    } catch (Exception e) {
                        android.util.Log.w("Cristal", "No se pudo iniciar el servicio", e);
                    }
                }
            });
        }

        // El usuario elige dónde guardar el respaldo
        @JavascriptInterface
        public void guardarArchivo(String nombre, String contenido) {
            runOnUiThread(() -> {
                respaldoPendiente = contenido;
                imagenPendiente = null;
                Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT)
                        .addCategory(Intent.CATEGORY_OPENABLE)
                        .setType("application/json")
                        .putExtra(Intent.EXTRA_TITLE, nombre);
                try {
                    startActivityForResult(i, GUARDAR);
                } catch (Exception e) {
                    js("respaldoGuardado(false)");
                }
            });
        }

        // Guarda una postal (imagen PNG) donde el usuario elija
        @JavascriptInterface
        public void guardarImagen(String nombre, String base64) {
            runOnUiThread(() -> {
                imagenPendiente = Base64.decode(base64, Base64.DEFAULT);
                Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT)
                        .addCategory(Intent.CATEGORY_OPENABLE)
                        .setType("image/png")
                        .putExtra(Intent.EXTRA_TITLE, nombre);
                try {
                    startActivityForResult(i, GUARDAR);
                } catch (Exception e) {
                    js("respaldoGuardado(false)");
                }
            });
        }

        @JavascriptInterface
        public void detener() {
            runOnUiThread(() -> stopService(new Intent(MainActivity.this, Servicio.class)));
        }
    }

    @Override
    public void onRequestPermissionsResult(int codigo, String[] permisos, int[] resultados) {
        if (codigo == PERMISOS) js("sincronizar()");
    }

    @Override
    protected void onResume() {
        super.onResume();
        js("window.sincronizar && sincronizar()");
    }

    // Mantiene viva la música en segundo plano y muestra la notificación con controles
    public static class Servicio extends Service {
        static Servicio activo;
        private static final String CANAL = "musica";
        private MediaSession sesion;
        private PowerManager.WakeLock despierto;

        // Pausar si se desconectan los audífonos
        private final BroadcastReceiver ruido = new BroadcastReceiver() {
            @Override
            public void onReceive(Context c, Intent i) {
                control("pause", 0);
            }
        };

        private static void control(String orden, long valor) {
            if (actual != null) actual.js("control('" + orden + "'," + valor + ")");
        }

        @Override
        public void onCreate() {
            super.onCreate();
            activo = this;
            if (Build.VERSION.SDK_INT >= 26) {
                getSystemService(NotificationManager.class).createNotificationChannel(
                        new NotificationChannel(CANAL, "Reproducción", NotificationManager.IMPORTANCE_LOW));
            }
            sesion = new MediaSession(this, "Cristal");
            sesion.setCallback(new MediaSession.Callback() {
                @Override public void onPlay() { control("play", 0); }
                @Override public void onPause() { control("pause", 0); }
                @Override public void onSkipToNext() { control("next", 0); }
                @Override public void onSkipToPrevious() { control("prev", 0); }
                @Override public void onSeekTo(long ms) { control("seek", ms); }
            });
            sesion.setActive(true);
            despierto = ((PowerManager) getSystemService(POWER_SERVICE))
                    .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "cristal:musica");
            despierto.setReferenceCounted(false);
            registerReceiver(ruido, new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY));
        }

        @Override
        public int onStartCommand(Intent i, int flags, int id) {
            mostrar();
            String orden = i == null ? null : i.getAction();
            if (orden != null) control(orden, 0);
            return START_NOT_STICKY;
        }

        private Notification.Action boton(int icono, String texto, String orden, int n) {
            PendingIntent p = PendingIntent.getService(this, n,
                    new Intent(this, Servicio.class).setAction(orden), PendingIntent.FLAG_IMMUTABLE);
            return new Notification.Action.Builder(icono, texto, p).build();
        }

        void mostrar() {
            MediaMetadata.Builder datos = new MediaMetadata.Builder()
                    .putString(MediaMetadata.METADATA_KEY_TITLE, titulo)
                    .putString(MediaMetadata.METADATA_KEY_ARTIST, artista)
                    .putString(MediaMetadata.METADATA_KEY_ALBUM, album)
                    .putLong(MediaMetadata.METADATA_KEY_DURATION, duracion);
            if (caratula != null) datos.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, caratula);
            sesion.setMetadata(datos.build());
            sesion.setPlaybackState(new PlaybackState.Builder()
                    .setActions(PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE
                            | PlaybackState.ACTION_PLAY_PAUSE | PlaybackState.ACTION_SKIP_TO_NEXT
                            | PlaybackState.ACTION_SKIP_TO_PREVIOUS | PlaybackState.ACTION_SEEK_TO)
                    .setState(sonando ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED,
                            posicion, sonando ? 1f : 0f, SystemClock.elapsedRealtime())
                    .build());

            Notification.Builder n = Build.VERSION.SDK_INT >= 26
                    ? new Notification.Builder(this, CANAL) : new Notification.Builder(this);
            PendingIntent abrir = PendingIntent.getActivity(this, 0,
                    new Intent(this, MainActivity.class)
                            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP),
                    PendingIntent.FLAG_IMMUTABLE);
            n.setSmallIcon(android.R.drawable.ic_media_play)
                    .setContentTitle(titulo)
                    .setContentText(artista)
                    .setLargeIcon(caratula)
                    .setContentIntent(abrir)
                    .setOnlyAlertOnce(true)
                    .setOngoing(sonando)
                    .setVisibility(Notification.VISIBILITY_PUBLIC)
                    .addAction(boton(android.R.drawable.ic_media_previous, "Anterior", "prev", 1))
                    .addAction(sonando
                            ? boton(android.R.drawable.ic_media_pause, "Pausar", "pause", 2)
                            : boton(android.R.drawable.ic_media_play, "Reproducir", "play", 3))
                    .addAction(boton(android.R.drawable.ic_media_next, "Siguiente", "next", 4))
                    .setStyle(new Notification.MediaStyle()
                            .setMediaSession(sesion.getSessionToken())
                            .setShowActionsInCompactView(0, 1, 2));
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(1, n.build(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            } else {
                startForeground(1, n.build());
            }
            if (sonando) despierto.acquire(60 * 60 * 1000L);
            else if (despierto.isHeld()) despierto.release();
        }

        @Override
        public void onTaskRemoved(Intent i) {
            stopSelf();
        }

        @Override
        public void onDestroy() {
            activo = null;
            unregisterReceiver(ruido);
            if (despierto.isHeld()) despierto.release();
            sesion.release();
            super.onDestroy();
        }

        @Override
        public IBinder onBind(Intent i) {
            return null;
        }
    }

    @Override
    protected void onDestroy() {
        stopService(new Intent(this, Servicio.class));
        if (actual == this) actual = null;
        web.destroy();
        super.onDestroy();
    }
}
