# Pulso Multi-Dispositivo — Carpeta Lista para Subir a GitHub + Vercel

Esta carpeta ya está compilada (sin `node_modules`), exactamente igual que tu proyecto `crm-admisiones-deploy`, lista para publicar en 1 minuto y abrir como App en tu iPhone/Android, iPad y Mac:

## 1. Publicar en Vercel (1 minuto)
1. Crea un repositorio privado nuevo en **GitHub** (por ejemplo, `pulso-jfb`) y arrastra dentro todos los archivos de esta carpeta (`index.html`, `assets`, `manifest.webmanifest`, `icon.svg`, `Code.gs`, `vercel.json`).
2. Entra en **Vercel** -> **Add New Project** -> elige `pulso-jfb`.
3. En *Framework Preset* deja **Other** -> pulsa **Deploy**.
4. En tu móvil abre tu URL `https://pulso-jfb.vercel.app` y pulsa **«Añadir a pantalla de inicio»** (te quedará un icono de app a pantalla completa).

## 2. Activar la Nube Privada (Google Drive + Calendar en vivo · 2 minutos)
1. En **Pulso**, pulsa arriba el botón **«Activar nube»** (o **«Nube»**).
2. Pulsa **«1. Abrir hoja PULSO_CLOUD_DB_JFB»** y luego **«2. Copiar código Apps Script»**.
3. En la hoja de Google Sheets ve a *Extensiones -> Apps Script*, pega el código, guarda y dale a *Implementar -> Nueva implementación -> Aplicación web* (*Ejecutar como: Yo* / *Acceso: Cualquier usuario*).
4. Pega la URL `/exec` y elige tu **PIN secreto** (mín. 6 caracteres) tanto en tu Mac como en tu móvil. A partir de ese instante ambos dispositivos comparten tareas, notas y leen tu Google Calendar en vivo.

## 3. Activar Google Tasks (opcional pero recomendado)
1. En el editor de Apps Script pulsa **Servicios → +**, elige **Google Tasks API** y pulsa **Añadir**.
2. Guarda e implementa una nueva versión. Pulso leerá tus listas de Google Tasks, creará las tareas abiertas de Pulso en la lista «Pulso» y sincronizará cambios y completados.
