# Tu fork: cómo está armado y cómo se actualiza

Este repo NO es "un fork con 300 commits propios". Es **upstream + tu trabajo**, y el
trabajo estaba sin commitear. Esta guía deja eso ordenado:

```
main      → espejo de upstream. NUNCA tiene cambios tuyos.
mi-fork   → donde vivís. main + tus commits.
```

`feat/argentina-portals` queda como marcador en el commit base, por si querés retomar
esa idea como PR a upstream.

## Regla de oro

`main` solo avanza de release en release, sin editar nada. Todo lo tuyo va en `mi-fork`.
El día que actualizás, el merge trae solo lo que upstream cambió, y los conflictos
aparecen únicamente en los archivos que vos tocaste (hoy: `web/`).

## Traer una versión nueva (ej. 1.40.0)

```bash
# 1. Actualizar el espejo. Elegí UNA de las dos:

# 1a. Con el updater oficial (recomendado: respeta el user layer)
git switch main
node update-system.mjs apply --confirm

# 1b. O a mano con el tag del release
git switch main
git fetch origin --tags
git merge --ff-only career-ops-v1.40.0

# 2. Bajar upstream a tu rama de trabajo
git switch mi-fork
git merge main

# 3. Si hay conflictos, son tuyos vs upstream en web/ — resolvelos acá.
#    Después de resolver: npm --prefix web test && npm --prefix web run typecheck
```

Si el release no te interesa (o te asusta), no hacés nada: `main` se queda quieto y
`mi-fork` sigue funcionando. El aviso de update se silencia con
`node update-system.mjs dismiss --version 1.40.0` (vuelve a aparecer en la siguiente).

## Qué NO hacer

- **No corras `node update-system.mjs apply` estando en `mi-fork`.** El updater escribe
  los archivos de sistema con `git checkout FETCH_HEAD -- <paths>`: en tu rama pisaría
  tus ediciones de `web/` sin preguntar. Siempre desde `main`.
- No mergees upstream en `mi-fork` sin mirar el diff: `git log --oneline mi-fork..main`
  antes del merge te dice qué entra.
- No hagas `git reset --hard` con trabajo sin commitear. Si tenés dudas:
  `git stash -u` o commit en una rama `wip/...`.

## Tu data no corre riesgo

Está todo gitignored (user layer): `cv.md`, `config/`, `modes/_profile.md`,
`modes/_custom.md`, `portals.yml`, `voice-dna.md`, `data/`, `reports/`, `documents/`,
`output/`, `dev-local/`. Ningún update, merge ni clone las toca.

Recuperación nuclear, si algo sale mal: `git clone` de tu fork en otra carpeta y copiás
esas rutas. Es exactamente lo que el propio updater recomienda.

## Higiene que ahorra dolor

```bash
git config rerere.enabled true   # recuerda cómo resolviste cada conflicto
git config rerere.autoupdate true
```

Y de vez en cuando, un seguro fuera del repo (no incluye datos personales):

```bash
git bundle create ~/career-ops-$(date +%F).bundle --all
```

## Tests: usá Node 22, o NO_COLOR=1

El repo declara `engines.node: ^22.13.0 || >=23.4.0`, pero con **Node 26** algunos
tests fallan por un cambio de comportamiento de Node, no del código:
`web/tests/lib/web-ts-alias-loader.test.mjs` compara la salida de un proceso hijo y
Node 26 la colorea (`\x1b[33mtrue\x1b[39m`), así que `"true function"` no coincide.

```bash
NO_COLOR=1 npm --prefix web test        # cualquier Node
# o, mejor, correr el repo con Node 22 LTS
```

Fallos conocidos que NO son tuyos (v1.40.0):

- `clis-coverage.test.mjs`: `docs/SUPPORTED_CLIS.md` documenta Oh My Pi (`omp`)
  pero `web/src/lib/clis.ts` no tiene la entrada. Gap de upstream.
- `profile-write-shape.test.mjs` (10): la ruta `/api/profile` cambió de forma en
  el refactor local y ese test todavía no la acompaña.

## Qué es divergencia real hoy

Solo `web/` (más dos docs). El resto de tus "customizaciones" son archivos de user layer
que ya están fuera de git. Si algún día querés que actualizar deje de doler del todo,
los candidatos a PR upstream son el fix del mensaje de error de cuota y el selector de
modelo; el refactor de profile/CV es el que sí es tuyo.

## Divergencia de principio: auto-apply

Upstream prohíbe el submit automático por diseño (web/AGENTS.md regla 3,
LEGAL_DISCLAIMER.md §5: "auto-submitting without human review" es uso inaceptable).
Este fork lo enmienda **conscientemente** — es tu cuenta, tu búsqueda y tu decisión —
y la enmienda está diseñada para que la herramienta siga siendo mejor que el spam
que los ATS ya detectan y auto-rechazan:

**Lo que NO cambia (intacto, con tests que lo siguen exigiendo):**

- La extensión de Chrome no tiene camino de submit;
  `tests/extension-bundle-sync.test.mjs` sigue fallando si aparece uno.
- Ningún LLM elige "submit": `drive.ts` sigue sin la acción en su vocabulario
  (`SUBMIT_RX`), y el planner solo draftea texto.
- El submit es una acción determinista del orquestador (Fase 2), disparada por
  (a) tu click en la cola de aprobación, o (b) el gate explícito por portal +
  score de `config/auto-apply.yml`. Nunca un prompt, nunca una decisión del modelo.

**Lo que cambia (Fase 1, construida):**

- **Banco de respuestas** — `data/answers-bank.md`: preguntas → respuestas con
  procedencia. `user-stated` pisa; `derived`/`planner-drafted` jamás pisa a un
  `user-stated`. Las sensibles (visa, salario, EEO) viajan prefilled pero
  SIEMPRE con tick humano. Las desconocidas quedan pendientes y las respondés
  una sola vez (`node answers-bank.mjs --pending`).
- Archivos nuevos del sistema: `lib/answers-bank.mjs` (motor canónico),
  `answers-bank.mjs` (CLI), `templates/answers-bank.template.md`,
  `web/src/lib/apply/answers-bank.mjs` (copia byte-a-byte con test de paridad),
  `tests/answers-bank.test.mjs`. El motor NO se parsea solo acá: cualquier cambio
  se edita en `lib/` y se copia (`cp lib/answers-bank.mjs web/src/lib/apply/`).

**Reglas de rate pactadas con vos (Fase 2 las implementa):**

- Cap global configurable; default 12/día, ajustable hasta ~30.
- LinkedIn Easy Apply: su propio tapón, máximo 5/día.
- CAPTCHA / anti-bot → handoff humano (la ventana a pantalla para vos),
  nunca evasión.

**Fase 2 (construida — la cola de aprobación):**

- **`config/auto-apply.yml`** (user layer) — la política: `mode: queue` (off = nada
  corre), `daily_cap: 12` (regulable), `prepare_min_score: 3.0`
  (línea del dueño, 2026-11-28: el 4.0 de upstream le resultó demasiado
  estricto; el archivo explícito manda, el default del motor lo acompaña),
  `portal_caps: {linkedin: 5}`, `schedule: "07:30"`.
- **`web/src/lib/auto/plan.mjs`** — el núcleo de decisiones puro, con tests
  (16): qué fila merece prepararse (solo `Evaluated` + score ≥ threshold +
  presupuesto restante + cap por portal), qué se retiene y por qué, qué se
  ignora y por qué.
- **`web/src/lib/auto/queue.mjs`** — la cola persistente
  (`data/auto-queue.json`, con .bak diario): entradas con su payload exacto
  (respuestas + stats del banco + screenshot + issues), stages
  queued → preparing → prepared / needs-you / failed → sent / discarded.
  Clasificación de portales anti-spoof (LinkedIn, ATS four, Navent).
- **Rutas `/api/auto/*`** — `queue` (GET/PATCH pausa — el botón rojo),
  `queue/build` (plan + entradas, con razones de held/skipped, blacklist
  respetada), `queue/discard`, `prepare` (NDJSON: abrir form → banco →
  planner residual → llenar → verificar → screenshot → cerrar;
  CAPTCHA/login → `handoffSession`, la ventana a pantalla para vos),
  `shot` (sirve el screenshot de revisión).
- **Página `/auto`** (nav "Auto") — presupuesto visible, construir/preparar,
  pausa global, y la superficie de revisión: payload campo por campo con
  etiqueta banco/planner/revisar + screenshot.
- **`web/src/lib/apply/draft-with-bank.ts`** — el ÚNICO flujo
  banco→planner→merge, compartido por la extensión y el orquestador
  (regla 1 de web/AGENTS.md: orquestar, nunca reimplementar).
- **`web/scripts/auto-cycle.mjs` + `install-auto-schedule.sh`** — el driver
  no atendido: mismos endpoints que la página (un solo code path), launchd
  diario leyendo tu `schedule` de la config.
- **Lo que la Fase 2c agregó (el click de Enviar):** `submitSession` en
  session.ts — el ÚNICO camino de submit del fork, determinista, nunca
  decisión del modelo, inalcanzable desde la extensión o el drive loop.
  `/api/auto/send` reabre el form, mapea el payload APROBADO por identidad
  (`send-match.mjs`: native name → label legible → posición solo si los
  conteos coinciden — nunca re-draftea), llena, verifica, clickea submit y
  **exige confirmación** para marcar `sent` (texto de confirmación o
  navegación limpia; sin evidencia → `needs-you` con la ventana en pantalla).
  Ashby nunca auto-envía (quirk documentado). El click es donde el
  presupuesto se gasta: re-check de daily_cap y portal_caps AHORA. Confirmado
  → `set-status.mjs --row N Applied` (el escritor canónico, mismo execFile
  que usa `/api/whats-new/applied`) — y su hook siembra el follow-up solo.
- **Lo que todavía NO existe:** Fase 3 — el opt-in por portal + score en
  `portals.auto` (hoy vacío = todo requiere tu click; `/api/auto/send` no lo
  lee). Después: sesiones con login (browser dedicado, tu nota del
  Edge/Chrome separados encaja ahí) y Fase 4 — el loop de respuestas.

**Navegación hasta el formulario, y honestidad del payload (2026-12-01).** Un
aviso de aggregator (cryptocurrencyjobs.co → Bitdeer → Breezy) mostró fallas que
se arreglaron acá:

- **Saltos.** `openSession` seguía UN solo "Apply". El camino real era aviso →
  puesto del empleador → `/apply`, así que la segunda página (0 campos) se leía
  como "sin formulario". Ahora sigue hasta 2 saltos (`MAX_APPLY_HOPS`), y
  `tryApplyTrigger` reconoce Breezy y Personio además de los ATS que ya tenía.
  Más saltos que eso no se adivinan: ahí entra el agente.
- **El agente dejó de ser Claude-only.** `driveSession` rechazaba cualquier CLI
  distinto de `claude`, así que el fallback agéntico era código muerto en
  OpenCode. Ahora los demás CLIs pasan por el mismo `runPlanner` del planeador
  de respuestas (sin `--resume`: re-manda el snapshot cada turno, cuesta más
  tokens). El vocabulario de acciones sigue sin "submit" y `SUBMIT_RX` sigue
  bloqueando controles de envío, así que la garantía no cambió.
- **`/auto` usa ese agente.** Antes, `needsDrive` cerraba la ventana y te
  mandaba a `/apply`. Ahora corre el drive (goal `reach`, 5 turnos), y si llega
  al formulario sigue el flujo determinista de banco → planner → fill →
  screenshot. Si se traba, la ventana queda a pantalla y la entrada va a
  `needs-you`.
- **Un newsletter no es una postulación** (`lib/apply/signup.mjs`, con tests).
  El email de Substack del aggregator entraba como `type=email` y
  `looksLikeApplicationForm` lo daba por formulario: la cola "preparó" una
  suscripción y la marcó lista. Se descartan los controles de formularios de
  captura (host del ESP, identidad del form, o un único control etiquetado como
  suscripción). "Email Address" no se toca: es el email real del ATS.
- **Etiquetas correctas con varias preguntas por contenedor.** El extractor
  tomaba el PRIMER label del contenedor: en Breezy, Full Name, Email y Phone
  comparten `.section`, así que los tres llegaban como "Full Name*". Ahora gana
  el label que sigue al control anterior.
- **Honeypots afuera.** `hp_7f2b` (aria-hidden, `left:-9999px`, `opacity:0`) se
  extraía como campo y se redactaba. Un honeypot lleno es señal de bot; se
  ignora cualquier control oculto o fuera del canvas.
- **El modelo no elige dónde vivís.** El planner respondió "San Jose, CA" al
  select de ubicación (opciones: San Jose / Austin) con
  `needs_confirmation:false`. Ahora `markUnconfirmedDecisions` marca toda
  respuesta del planner sobre ubicación/reubicación, y deja intactas las del
  banco o del perfil.
- **Placeholder con valor centinela.** El select de Breezy usa
  `<option value="?">`: `verifyFill` lo leía como lleno. Ahora un option vacío o
  centinela cuenta como vacío y el aviso "required and still empty" aparece.
- **Contador de intentos.** La UI mostraba `attempts + 1` ("intento 2" tras una
  sola corrida); ahora dice `intentos: N`.

**Riesgos asumidos:** los ToS de cada portal son tuyos que leer; LinkedIn es el
más agresivo con cuentas automatizadas (por eso el discovery va por las alertas
de email → `linkedin-watch.mjs`, contacto bot cero). El diseño con gates existe
para que el volumen no destruya la señal de calidad que hace que esto funcione.
