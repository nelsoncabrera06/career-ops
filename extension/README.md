# career-ops — extensión de aplicación asistida

Panel lateral de Chrome para rellenar la aplicación que tienes abierta, con
**tus** datos, en **tu** navegador. No sustituye al flujo `/apply` de la web:
aquél abre su propio Playwright; éste trabaja en la pestaña donde ya estás
logueado, con tus sesiones, tu 2FA y tus contraseñas guardadas.

Dos pestañas, un mismo motor local:

- **Formulario** — lee los campos de la página y redacta cada respuesta.
- **Chat** — pega una pregunta del formulario y recibes solo la respuesta, lista
  para copiar (una cover letter de 250-400 palabras, un «why us?», un follow-up
  como «hazla más corta»).

```text
tu pestaña (formulario real)
   │  content script: lee los campos, escribe los que apruebas
   ▼
extensión (panel lateral)
   │  POST /api/apply/extension/answers   ·  formulario
   │  POST /api/apply/extension/chat      ·  chat
   ▼
career-ops local  →  tu CLI (claude/codex/opencode/…)
   │  lee cv.md, config/profile.yml, reports/
   ▼
respuestas  →  las revisas  →  se escriben  →  TÚ envías
```

## Lo que no hace, por diseño

- **No envía nada.** No hay ruta de código que pulse «Enviar»: el content
  script no tiene acceso a botones, y `tests/extension-bundle-sync.test.mjs`
  falla si aparece un `.submit()`/`requestSubmit()` en el código que se ejecuta.
- **No llama a ningún modelo.** Las respuestas las redacta la app local con tu
  CLI y tus ficheros; la extensión sólo transporta el formulario y las
  respuestas.
- **No nace con permiso para ver tus pestañas.** Al instalar no puede leer nada.
  Obtiene acceso de dos formas, y sólo esas dos: (a) `activeTab`, que dura lo que
  dura la pestaña en la que pulsaste el icono; o (b) un permiso de sitio que TÚ
  concedes una vez con el botón **Dar acceso** del panel, y que Chrome enseña en
  su propio diálogo. No hay `<all_urls>` en `permissions`.
- **No rellena preguntas legales, de visado, salario o demográficas.** El
  servidor ya las rechaza (`web/src/lib/apply/answer-prompt.mjs`) y el panel las
  deja desmarcadas con la etiqueta *revísalo tú*.
- **El chat no rellena nada.** Devuelve texto y un botón **copiar**; pegarlo en
  el formulario es tuyo. Ni siquiera intenta adivinar en qué campo va.

## Instalación (una vez)

```bash
# 1. Iconos y copia del extractor de campos (generado, no se edita a mano)
node extension/scripts/make-icons.mjs
node extension/scripts/build.mjs

# 2. Autoriza la extensión en la app local — imprime el id y la línea exacta
node extension/scripts/extension-id.mjs --env
#   → CAREER_OPS_ALLOWED_ORIGINS=chrome-extension://<id>
#   Añádela a web/.env.local (esa línea ya está puesta si clonaste esto tal cual).

# 3. Arranca la app
cd web && npm run dev
```

En Chrome:

1. `chrome://extensions` → activa **Modo de desarrollador**.
2. **Cargar descomprimida** → elige esta carpeta (`extension/`).
3. Fija el icono en la barra. Al pulsarlo, la extensión abre el panel lateral
   **y** recibe `activeTab` para esa pestaña.

> **Por qué el icono importa.** `activeTab` es un permiso que Chrome concede al
> *invocar* la extensión, y abrir el panel desde el menú de Chrome no es una
> invocación. Si el panel ya estaba abierto y navegas a otra oferta, o lo abres
> desde el menú lateral, el panel te ofrecerá **Dar acceso** (un diálogo de
> Chrome, una vez por navegador) y a partir de ahí funciona siempre.

> Si mueves la carpeta o recargas la extensión, el id no cambia: está fijado por
> el campo `key` del manifiesto. Si lo regeneras con `--force`, el id cambia y
> hay que actualizar `CAREER_OPS_ALLOWED_ORIGINS`.

## Uso

1. Abre **la aplicación** (no la oferta): el formulario con los campos.
2. Pulsa el icono → panel lateral → **Analizar esta página**.
3. Opcional: escribe empresa y puesto. Es lo que usa para localizar el reporte
   de esa oferta; sin eso usa el título de la página.
4. **Redactar respuestas**. Verás el log en vivo (una ejecución del planner
   tarda entre uno y tres minutos).
5. Revisa y edita cada respuesta. Desmarca lo que no quieras; lo que está
   marcado se escribe en la página.
6. **Rellenar aprobados**. Antes de escribir nada, el panel adjunta tu CV: le
   pide el archivo a la app local (`GET /api/apply/cv`, que lo lee de
   `config/profile.yml → application.cv_path`) y lo deja en el campo de subida
   del formulario. Va primero a propósito — el ATS parsea el documento y
   rellena campos por su cuenta, así que escribir encima de un formulario a
   medio parsear es cómo terminan dos currículums pegados.
   Después escribe las respuestas y te dice qué quedó pendiente y por qué
   (opción que no coincide, valor que el widget no aceptó).
7. Revisa el formulario y envíalo tú.

**Copiar todo** vuelve a poner las respuestas en el portapapeles, por si el ATS
no coopera.

## Chat (una pregunta, una respuesta)

La pestaña **Chat** es para las preguntas que no quieres delegar al formulario
entero: pegas la pregunta tal cual la ves en la página y recibes solo la
respuesta.

1. Pega la pregunta (por ejemplo el texto de un campo *Cover Letter*).
2. La empresa y el puesto se leen **automáticamente de la pestaña abierta**
   (schema.org `JobPosting`, `og:site_name`, cabecera del posting). Puedes
   corregirlos en **Contexto de la oferta**; lo que escribas ahí gana y no se
   sobrescribe. Si Chrome no deja leer la pestaña, el chat funciona igual con lo
   que el modelo pueda sacar del título y la URL.
3. **Enviar** (o ⌘/Ctrl + Enter). La respuesta aparece en streaming, con su
   conteo de palabras en la cabecera.
4. **copiar** y pégala en el campo. **Nueva conversación** limpia el hilo.

Es una conversación de verdad: los turnos anteriores viajan con la pregunta, así
que «hazla más corta» o «tutéala» funcionan. El contrato de la respuesta es
explícito — nada de preámbulos, encabezados ni markdown, y la longitud que pida
la pregunta se respeta — porque el texto que copias es el que acaba en el
formulario.

El chat corre con las mismas reglas que el formulario: lee `cv.md`,
`config/profile.yml`, `modes/_profile.md`, `article-digest.md` y el reporte de la
oferta, y no inventa nada que no esté ahí. No rellena campos: la respuesta se
copia, y pegarla es tuyo.

**Qué NO adjunta.** Solo el campo cuyo label dice CV/résumé/curriculum. Un
"Cover letter" o un "Portfolio" se quedan para ti: subir el documento
equivocado a un campo que no es el suyo es peor que dejarlo vacío. Si el ATS
no tiene campo de CV, el panel lo dice (`CV sin adjuntar: …`) en vez de
callarse.

## Qué lee y cómo

`content/extract-dom.js` es **generado** desde
`web/src/lib/apply/extract-dom.mjs`, el mismo módulo que usa el flujo `/apply`
de la web vía Playwright. Una sola implementación de «qué es un campo de
formulario», sin deriva entre los dos caminos:

```bash
node extension/scripts/build.mjs          # regenerar
node extension/scripts/build.mjs --check  # falla si está desincronizado (lo corre el test suite)
```

Cubre inputs, textareas, selects, radios, checkboxes y widgets tipo react-select
(estos últimos se detectan y se dejan para tu mano: escribir a ciegas en un
combobox puede borrar la selección). Funciona con formularios en iframe
(Greenhouse/Ashby embebidos): cada marco se lee y se rellena por separado, con
los ids aislados por marco.

## Ficheros

| Fichero | Qué es |
|---|---|
| `manifest.json` | MV3; `key` fija el id de la extensión |
| `background.js` | Único punto que toca pestañas: inyecta y enruta mensajes |
| `content/content.js` | Responde a extraer/rellenar. Sin red, sin envío |
| `content/extract-dom.js` | **Generado** desde `web/src/lib/apply/extract-dom.mjs` |
| `sidepanel.html/.css/.js` | La interfaz y la única parte que habla con la app local |
| `scripts/` | `build`, `make-icons`, `new-key`, `extension-id` |

## Problemas típicos

| Síntoma | Causa |
|---|---|
| «sin conexión» | `web` no está corriendo, o `CAREER_OPS_ALLOWED_ORIGINS` no incluye el id (`--env` te lo imprime). |
| «Chrome no me deja leer esta pestaña» | El panel ya estaba abierto antes de llegar a esa página (o lo abriste desde el menú lateral), así que no hubo clic de invocación. Pulsa **Dar acceso**, o el icono de career-ops con la pestaña delante. |
| «no he encontrado campos» | Estás en la oferta, no en el formulario. Abre el «Apply». |
| Algún campo queda «necesitan tu mano» | Combobox, fichero o una opción que no coincide letra por letra. |
