import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

// Watchdog / self-heal del sync: cada N segundos un tick revisa TODAS las
// tablas registradas y decide qué hacer con cada una:
//   - nunca empezó el snapshot  -> arranca la FASE 1 (list_snapshot)
//   - snapshot interrumpido     -> retoma desde el cursor durable
//   - cursor de deltas perdido  -> fuerza un re-snapshot
//   - snapshot completo         -> drena la FASE 2 (document_deltas)
//   - error transitorio previo  -> se reintenta solo en este tick
//
// Cada tick hace un trabajo ACOTADO (presupuesto de páginas/lotes) y persiste
// los cursores; el progreso continúa tick a tick sin loops infinitos ni sleeps.
// Convex no superpone ejecuciones del mismo cron: si un tick sigue corriendo,
// el siguiente se saltea.
const INTERVALO_SEGUNDOS = 10;

const crons = cronJobs();

crons.interval(
  "sync watchdog (snapshot + deltas)",
  { seconds: INTERVALO_SEGUNDOS },
  internal.runSync.tickSync,
  {},
);

export default crons;
