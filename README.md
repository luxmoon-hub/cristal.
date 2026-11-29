# Cristal para Android

Reproductor FLAC. La app instalada no usa internet ni depende de ninguna página.

## Obtener el APK con GitHub
1. Crea un repositorio nuevo y sube **el contenido** de esta carpeta (`app`, `build.gradle`, `settings.gradle`, `README.md`).
2. **Add file → Create new file**, escribe el nombre `.github/workflows/apk.yml`, pega el contenido de ese archivo y haz **Commit changes**.
3. Abre **Actions → Crear APK** y espera a que termine (marca verde).
4. Entra en la ejecución, descarga **Cristal-APK** (ZIP) y extrae `Cristal.apk`.
5. Pásalo al teléfono, ábrelo y permite instalar apps de esa fuente.

## Con Android Studio
Abre esta carpeta y usa **Build → Build APK(s)**.

## Limitaciones
- Sin controles en la notificación ni en la pantalla de bloqueo.
- Android puede detener la música en segundo plano.
- Los FLAC se copian dentro de la app (ocupan espacio adicional). Al desinstalar se borra la copia.
