# convex-sync-motherduck

Componente de Convex que replica tablas de Convex hacia **DuckDB** (local o MotherDuck) mediante un pipeline **CDC** (Change Data Capture): snapshot inicial + stream incremental de deltas, con cursores durables, idempotencia y recuperación ante fallos.

> Demo: **NotChat CRM**, un CRM B2C donde un negocio gestiona conversaciones con sus consumidores finales. El foco del proyecto es el componente de sync, no la UI.

---

## Tabla de contenidos

- [Arquitectura](#arquitectura)
- [Diagrama del flujo](#diagrama-del-flujo)
- [Cómo levantar el entorno](#cómo-levantar-el-entorno)
- [Configuración (setConfig)](#configuración-setconfig)
- [Cómo correr el seed](#cómo-correr-el-seed)
- [Cómo correr el sync](#cómo-correr-el-sync)
- [Cómo correr los tests](#cómo-correr-los-tests)
- [Decisiones de arquitectura](#decisiones-de-arquitectura)
- [Qué decidí testear y qué no, y por qué](#qué-decidí-testear-y-qué-no-y-por-qué)
- [Cómo se recupera de fallos](#cómo-se-recupera-de-fallos)
- [Escalabilidad a 10x](#escalabilidad-a-10x)
- [Limitaciones conocidas](#limitaciones-conocidas)
- [Uso de IA](#uso-de-ia)

---

## Arquitectura

El sync está partido en tres responsabilidades, ubicadas según qué runtime necesitan:

- **Componente `convex-sync-duck`** (runtime Convex): lee de Convex vía los endpoints de Streaming Export (`list_snapshot` y `document_deltas`) usando `fetch`, y mantiene el **estado durable** del sync (config, cursores, estado del snapshot, observabilidad) en sus propias tablas.
- **Writer (`duckWriter.ts`, app, `"use node"`)**: escribe en DuckDB usando la librería nativa `@duckdb/node-api`. Vive en la app porque los componentes de Convex no admiten la directiva `"use node"`, y la librería de DuckDB requiere el runtime de Node.
- **Orquestador (`runSync.ts`, app)**: coordina el flujo. Lee el estado durable, decide si snapshotear / retomar / ir a deltas, pide los datos al componente, los pasa al writer, y avanza el cursor **solo después** de confirmar la escritura. Se ejecuta de forma recurrente mediante un **cron** (`crons.ts`).

Esta separación es deliberada: el componente es una **librería reutilizable** que no conoce las tablas concretas del CRM (las recibe por parámetro), mientras que la parte que toca Node/DuckDB queda del lado de la app, que sí puede ejecutarla.

> **Nota sobre el reparto componente/app:** idealmente todo el sync viviría dentro del componente, pero la incompatibilidad entre `"use node"` (que DuckDB requiere) y los componentes de Convex (que no lo permiten) obliga a delegar la escritura física a la app. El componente sigue siendo el dueño de la lógica de sincronización y del estado; la app solo le presta la capacidad de Node que le falta.

---

## Diagrama del flujo

```
   ┌─────────────┐   write     ┌──────────────────┐
   │   Cliente   │ ──────────► │      Convex      │
   │  (NotChat)  │             │  (base operativa)│
   └─────────────┘             └────────┬─────────┘
                                        │
                         Streaming Export (HTTP)
                    list_snapshot / document_deltas
                                        │
                                        ▼
   ┌────────────────────────────────────────────────────────┐
   │             COMPONENTE  convex-sync-duck               │
   │  • lee páginas / lotes vía fetch                       │
   │  • guarda config + estado durable (cursores, estado)   │
   └───────────────┬────────────────────────────┬───────────┘
                   │ (filas / deltas)           │ (cursores)
                   ▼                            ▼
   ┌────────────────────────────┐   ┌────────────────────────────┐
   │  ORQUESTADOR  runSync.ts   │   │syncConfig + cursorDurables │
   │  (cron cada N segundos)    │◄─►│(config + estado por tabla) │
   │  • decide snapshot/delta   │   └───────────────────────────┘
   │  • avanza cursor AL FINAL  │
   └───────────────┬────────────┘
                   │ (escribe, "use node")
                   ▼
   ┌────────────────────────────┐
   │   WRITER  duckWriter.ts    │
   │   @duckdb/node-api         │
   └───────────────┬────────────┘
                   ▼
            ┌──────────────┐
            │    DuckDB     │  (destino / réplica)
            └──────────────┘
```

---

## Cómo levantar el entorno

### Requisitos

- [bun](https://bun.sh)
- [Docker](https://www.docker.com/) + Docker Compose (para el backend de Convex self-hosted)

### 1. Backend de Convex self-hosted

> Los endpoints de Streaming Export (`list_snapshot` / `document_deltas`) **no están disponibles en el plan gratuito de Convex Cloud**, por eso este proyecto usa Convex local self-hosted, que los habilita.

```bash
# Levantar backend + dashboard (desde la carpeta con el docker-compose.yml)
docker compose up

# Generar la admin key (en otra terminal)
docker compose exec backend ./generate_admin_key.sh
```

- Backend: `http://localhost:3210`
- Dashboard: `http://localhost:6791`

### 2. Variables de entorno

Crear un archivo `.env.local` con:

```
CONVEX_SELF_HOSTED_URL=http://localhost:3210
CONVEX_SELF_HOSTED_ADMIN_KEY=<la admin key generada arriba>
DUCKDB_PATH=./local.duckdb        # opcional; default ./local.duckdb
# Para MotherDuck (opcional): MOTHERDUCK_TOKEN=...
```

### 3. Instalar dependencias y arrancar

```bash
bun install
bunx convex dev
```

---

## Configuración (setConfig)

La configuración del sync (origen Convex + destino DuckDB/MotherDuck) se guarda de forma durable en el componente vía `setConfig`. Si no se corre, el orquestador cae a las variables de entorno como fallback.

```bash
# Usa las env vars (origin/adminKey) y DuckDB local por defecto:
bunx convex run setConfig:run

# Ver la config vigente (con secretos enmascarados):
bunx convex run setConfig:ver
```

El destino se infiere: si hay `MOTHERDUCK_TOKEN`, usa MotherDuck; si no, DuckDB local. Esto permite cambiar de destino sin tocar código.

---

## Cómo correr el seed

El seed inserta datos de prueba (500 contactos, 2000 mensajes, 5 tipos de atributo, 1000 contactAttributes, distribuidos entre 3 tenants). Es **idempotente** (wipe-first: borra antes de insertar), así que correrlo varias veces no duplica datos.

```bash
bunx convex run seed:run
```

---

## Cómo correr el sync

El sync se ejecuta automáticamente mediante un **cron** (`crons.ts`) que dispara un tick cada N segundos. Cada tick hace trabajo acotado (presupuesto de páginas/lotes por tabla) y persiste los cursores; el progreso continúa tick a tick.

También se puede disparar un tick manualmente:

```bash
bunx convex run runSync:correrSync
```

Verificar el estado observable del sync por tabla:

```bash
bunx convex run runSync:verEstado
```

Verificar los conteos reales en DuckDB (para comparar contra Convex):

```bash
bunx convex run duckWriter:contarFilas '{"tableNames": ["contactos", "AtributesTypes", "contactAtributes", "messages"]}'
```

---

## Cómo correr los tests

```bash
bun run test         # modo watch
bun run test:once    # corre una vez y termina
```

Los tests automatizados (con `convex-test`) están en `convex/components/convex-sync-duck/cursorDurable.test.ts`.

---

## Decisiones de arquitectura

### Idempotencia

La aplicación de cambios al destino es idempotente, garantizada por dos mecanismos combinados:

1. **`INSERT ... ON CONFLICT (_id) DO UPDATE`**: usamos el `_id` de Convex como primary key en DuckDB. Reaplicar un upsert sobre un `_id` existente actualiza en lugar de duplicar.
2. **Deduplicación por `_id` dentro del lote**: `document_deltas` puede traer el mismo `_id` varias veces si cambió varias veces desde el cursor. Antes de aplicar, deduplicamos quedándonos con la **última** aparición (el estado final). Esto además evita un bug del índice ART de DuckDB que se dispara al hacer `ON CONFLICT` repetido sobre la misma clave en un mismo batch (`node without metadata in ARTOperator::Insert`).

Combinado con que **el cursor solo avanza después de confirmar la escritura**, esto garantiza consistencia eventual: si un lote se reprocesa tras un fallo, el resultado final es idéntico.

### Cursores durables

El estado del sync vive en la tabla `cursorDurable` (una fila por tabla sincronizada), dentro del componente. Guarda:

- `snapshotEstado`: `pendiente` / `en_progreso` / `completo`.
- `snapshotCursor`: cursor de paginación de `list_snapshot`, para retomar un snapshot interrumpido.
- `snapshotTs`: timestamp del snapshot, que es el cursor inicial de los deltas.
- `deltaCursor`: cursor del stream incremental.
- `rowsApplied`, `lastError`, `updatedAt`: observabilidad.

**Regla clave:** el cursor avanza **únicamente después** de que la escritura en DuckDB fue confirmada. Si algo falla en el medio, el cursor no avanza y el próximo tick reprocesa ese lote (idempotente, sin daño).

### Watchdog / self-heal (cron)

Un cron (`crons.ts`) dispara un tick cada N segundos que revisa todas las tablas y decide qué hacer con cada una: arrancar el snapshot si nunca empezó, retomarlo si quedó a medias, forzar re-snapshot si se perdió el cursor de deltas, o drenar deltas si el snapshot está completo. Cada tick hace trabajo acotado y reintenta solo tras un error (porque el error no avanza cursores). Convex garantiza que no se superponen ejecuciones del mismo cron.

### Manejo de enteros de 64 bits

Convex usa enteros de 64 bits (nanosegundos) para `snapshot`, `cursor` y `_ts`. JavaScript pierde precisión más allá de ~16 dígitos, y estos valores tienen 19. Para no corromperlos, se interceptan en el JSON **como texto** (antes de `JSON.parse`) y se conservan como **string** de punta a punta; al enviarlos al endpoint se inyectan crudos en el body (como número JSON). Nunca pasan por `Number()`.

### Configuración durable (setConfig)

La config (origen + destino) se guarda en una fila única de la tabla `syncConfig` del componente, vía `setConfig`. El orquestador la lee de ahí (con fallback a env vars), lo que permite cambiar entre DuckDB local y MotherDuck sin tocar código, cumpliendo con el patrón de configuración del componente.

### Schema migrations

- **Columna nueva (aditiva):** la estrategia es detectar las columnas nuevas declaradas en el registro y aplicar `ALTER TABLE ... ADD COLUMN` para cada una en el destino. (Documentado como decisión; ver Limitaciones conocidas para el estado de implementación.)
- **Cambio de tipo de una columna existente:** decisión documentada: forzar un re-snapshot completo de esa tabla (vía `reiniciarSnapshot`), ya que no hay una conversión segura genérica.

---

## Qué decidí testear y qué no, y por qué

### Tests automatizados (con `convex-test`)

Testée con `convex-test` las **funciones del estado durable** del componente, que son lógica pura de Convex (mutations/queries sin dependencias externas):

- `asegurarFila` es idempotente (no crea filas duplicadas).
- `completarSnapshot` deja el estado en `completo` y el `deltaCursor` inicializado al `snapshotTs`.
- `guardarProgresoSnapshot` deja el estado en `en_progreso` con el cursor parcial.
- `guardarCursorDelta` avanza el cursor de deltas.
- `reiniciarSnapshot` vuelve todo a `pendiente` y limpia los cursores.

### Tests que dejé como verificación manual (y por qué)

Los seis tests end-to-end que pide el doc (snapshot completo, deltas en orden, idempotencia, deletes, recovery, schema migration aditiva) verifican el **resultado en DuckDB**. `convex-test` es un mock en memoria que **no ejecuta `"use node"`, no abre DuckDB y no hace `fetch` reales** (es una limitación documentada de la herramienta). Como mi sync depende de esos tres elementos externos, esos casos no son testeables de punta a punta con `convex-test` sin mockear todo el destino —lo que testearía el mock, no el sistema real—.

Por eso los verifiqué **manualmente** contra el backend y DuckDB reales:

- **Snapshot completo:** tras sembrar N filas y correr el sync, `contarFilas` en DuckDB coincide exactamente con los conteos de Convex (verificado para las 4 tablas: 500 / 5 / 1000 / 2000).
- **Idempotencia:** correr el sync dos veces seguidas sin cambios en origen deja DuckDB idéntico.
- **Deltas y deletes:** modificar/borrar filas en Convex y correr el sync refleja los cambios en DuckDB (conteos convergen).
- **Recovery:** simulé interrupción a mitad de snapshot de dos formas — (1) error controlado en la página 2 de `messages`, dejando el estado en `running` con cursor parcial; (2) corte del proceso. Al reanudar, el log muestra `RETOMANDO desde cursor ...` y el conteo final es idéntico a un snapshot ininterrumpido.
- **Schema migration aditiva:** se verifica manualmente agregando una columna nueva en el registro y comprobando que aparezca en la tabla de DuckDB sin perder datos existentes. No se automatiza con `convex-test` por la misma razón que los demás (depende del `ALTER TABLE` real en DuckDB).

### Tests que dejé explícitamente fuera

- **Performance / carga sostenida (burst de 1000 inserts/seg):** fuera de alcance por tiempo. La arquitectura lo soporta conceptualmente (cursor durable + idempotencia + reintentos por tick), pero no lo verifiqué bajo carga.

---

## Cómo se recupera de fallos

| Escenario                          | Comportamiento                                                                                                                                                                                                           |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Crash a mitad de snapshot**      | El `snapshotCursor` durable guarda la última página confirmada. Al reiniciar (próximo tick del cron), retoma la paginación desde ahí (no desde cero). Verificado.                                                        |
| **Crash a mitad de deltas**        | El `deltaCursor` solo avanza tras confirmar la escritura. Al reiniciar, reprocesa el último lote no confirmado (idempotente).                                                                                            |
| **DuckDB caído**                   | La escritura falla, el cursor no avanza, se registra `lastError`. El próximo tick del cron reintenta solo desde el último cursor. (No hay backoff explícito: el reintento es por re-ejecución del cron cada N segundos.) |
| **Tabla destino borrada a mano**   | El watchdog detecta inconsistencias del estado y puede forzar un re-snapshot vía `reiniciarSnapshot`. (Ver Limitaciones conocidas para el alcance actual de la detección automática.)                                    |
| **Cursor de deltas perdido**       | El tick lo detecta (snapshot `completo` sin `deltaCursor`) y fuerza un re-snapshot de esa tabla.                                                                                                                         |
| **Mismo delta aplicado dos veces** | `ON CONFLICT` + dedup por `_id` → estado final idéntico, sin duplicados.                                                                                                                                                 |

---

## Escalabilidad a 10x

- El snapshot ya pagina, así que el volumen no rompe la memoria (se procesa página por página, con presupuesto acotado por tick).
- Los cursores durables permiten reanudar trabajos largos sin reempezar.
- El cron con presupuesto por tick distribuye el trabajo en el tiempo en lugar de un único proceso largo.
- **Cuellos de botella a 10x y cómo escalaría:** la aplicación lote-por-lote es secuencial por tabla; se podría paralelizar el sync de distintas tablas usando el scheduler de Convex. El intervalo del cron y el presupuesto por tick (`MAX_PAGINAS_SNAPSHOT_POR_TICK`, `MAX_LOTES_DELTAS_POR_TICK`) son parámetros ajustables según el volumen.

---

## Limitaciones conocidas

Siendo honesto sobre lo que no quedó resuelto o tiene aristas:

- **Atomicidad del lote de deltas:** cada lote se aplica en transacciones **por tabla** (upserts y deletes en transacciones DuckDB separadas), no en una única transacción global que abarque todas las tablas. El doc sugiere una sola transacción por batch. En la práctica el sistema converge igual gracias a la idempotencia y a que el cursor solo avanza tras confirmar, pero es una diferencia con el ideal.
- **Schema migration aditiva (`ALTER TABLE`):** la estrategia está definida y documentada, y la verificación es manual; la detección/aplicación 100% automática del `ALTER TABLE ... ADD COLUMN` al cambiar el registro quedó como mejora pendiente por tiempo.
- **Detección de tabla destino borrada a mano:** el componente puede forzar re-snapshot vía `reiniciarSnapshot` y el watchdog cubre el caso de cursor perdido; la detección automática del caso "la tabla existía pero fue borrada" no está completamente automatizada.
- **Reintentos sin backoff explícito:** ante fallo del destino, el reintento ocurre por la re-ejecución periódica del cron, no con un backoff exponencial dedicado.

---

## Uso de IA

- **Qué hizo la IA:** La IA me ayudó a entender Convex, DuckDB y el patrón CDC desde cero, ya que no conocía ninguna de estas tecnologías, y aceleró la escritura de partes del código generándolas a partir de mis indicaciones.
- **Qué hice yo:** Tomé las decisiones de arquitectura (cómo manejar idempotencia, cursores, recovery), dirigí la generación de código, revisé y entendí lo generado antes de incorporarlo, y diagnostiqué/corregí los bugs que aparecieron — por ejemplo, el descuadre por falta de cursor durable y el bug del índice ART de DuckDB.

---

## Estructura del proyecto

```
convex/
├── schema.ts                         # schema de la app (contactos, messages, etc.)
├── seed.ts                           # seed idempotente
├── duckWriter.ts                     # writer DuckDB ("use node")
├── runSync.ts                        # orquestador (tick del cron) + utilidades
├── crons.ts                          # cron: dispara el tick del sync cada N seg
├── setConfig.ts                      # setea la config durable del componente
└── components/
    └── convex-sync-duck/
        ├── convex.config.ts          # definición del componente
        ├── schema.ts                 # syncConfig + cursorDurable
        ├── convex_sync_duck.ts       # config + estado durable + lectura de Convex
        └── cursorDurable.test.ts     # tests automatizados
```
