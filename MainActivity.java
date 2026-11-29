package app.cristal.player;

import android.app.Activity;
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

public class MainActivity extends Activity {
    // Dirección interna: se responde con los archivos del APK, nunca sale a la red
    private static final String HOST = "appassets.androidplatform.net";
    private static final int ELEGIR = 1;
    private WebView web;
    private ValueCallback<Uri[]> respuesta;

    @Override
    protected void onCreate(Bundle estado) {
        super.onCreate(estado);
        web = new WebView(this);
        web.setBackgroundColor(Color.rgb(13, 11, 20));

        FrameLayout raiz = new FrameLayout(this);
        raiz.setBackgroundColor(Color.rgb(13, 11, 20));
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

        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) {
                Uri u = r.getUrl();
                if (!HOST.equals(u.getHost())) return null;
                String ruta = u.getPath() == null ? "" : u.getPath().substring(1);
                if (ruta.isEmpty()) ruta = "index.html";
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
        web.evaluateJavascript(
                "(function(){if(document.getElementById('reproductor').classList.contains('abierto'))"
                + "{abrirReproductor(false);return true}"
                + "if(vista.nombre!=='inicio'){ir('inicio');return true}return false})()",
                usado -> { if (!"true".equals(usado)) moveTaskToBack(true); });
    }

    @Override
    protected void onDestroy() {
        web.destroy();
        super.onDestroy();
    }
}
