/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { describe, it, expect } from "vitest";
// 1. Importamos 'components' de forma independiente a 'api'
import { components } from "../../_generated/api";
import schema from "./schema";

// Captura los módulos del componente
const modules = import.meta.glob("./**/*.ts");

describe("cursor durable", () => {
  it("asegurarFila es idempotente", async () => {
    // 2. Inicializamos el entorno de pruebas vacío
    const t = convexTest(schema, modules);

    // 3. Registramos explícitamente el componente con su nombre y sus módulos
    t.registerComponent("convex_sync_duck", schema, modules);

    // 4. Llamamos a las funciones usando el objeto 'components' directamente
    // (y usamos el nombre correcto con guiones bajos 'convex_sync_duck')
    await t.mutation(
      components.convex_sync_duck.convex_sync_duck.asegurarFila,
      {
        tableName: "contactos",
      },
    );

    await t.mutation(
      components.convex_sync_duck.convex_sync_duck.asegurarFila,
      {
        tableName: "contactos",
      },
    );

    const estado = await t.query(
      components.convex_sync_duck.convex_sync_duck.obtenerEstado,
      { tableName: "contactos" },
    );

    // Solo existe una fila, y arrancó en "pendiente".
    expect(estado).not.toBeNull();
    expect(estado?.snapshotEstado).toBe("pendiente");
    expect(estado?.rowsApplied).toBe(0);
  });

  it("completar snapshot", async () => {
    const t = convexTest(schema, modules);

    t.registerComponent("convex_sync_duck", schema, modules);

    await t.mutation(
      components.convex_sync_duck.convex_sync_duck.asegurarFila,
      {
        tableName: "contactos",
      },
    );

    await t.mutation(
      components.convex_sync_duck.convex_sync_duck.completarSnapshot,
      {
        tableName: "contactos",
        snapshotTs: "12345",
        rowsDelta: 10,
      },
    );

    const estado = await t.query(
      components.convex_sync_duck.convex_sync_duck.obtenerEstado,
      {
        tableName: "contactos",
      },
    );

    expect(estado).not.toBeNull();
    expect(estado?.snapshotEstado).toBe("completo");
    expect(estado?.snapshotTs).toBe("12345");
    expect(estado?.rowsApplied).toBe(10);
  });

  it("guardar progreso snapshot", async () => {
    const t = convexTest(schema, modules);

    t.registerComponent("convex_sync_duck", schema, modules);

    await t.mutation(
      components.convex_sync_duck.convex_sync_duck.asegurarFila,
      {
        tableName: "contactos",
      },
    );

    await t.mutation(
      components.convex_sync_duck.convex_sync_duck.guardarProgresoSnapshot,
      {
        tableName: "contactos",
        snapshotCursor: "12345",
        snapshotTs: "12345",
        rowsDelta: 10,
      },
    );

    const estado = await t.query(
      components.convex_sync_duck.convex_sync_duck.obtenerEstado,
      {
        tableName: "contactos",
      },
    );

    expect(estado).not.toBeNull();
    expect(estado?.snapshotEstado).toBe("en_progreso");
    expect(estado?.snapshotCursor).toBe("12345");
    expect(estado?.snapshotTs).toBe("12345");
    expect(estado?.rowsApplied).toBe(10);
  });

  it("guardar cursor delta", async () => {
    const t = convexTest(schema, modules);

    t.registerComponent("convex_sync_duck", schema, modules);

    await t.mutation(
      components.convex_sync_duck.convex_sync_duck.asegurarFila,
      {
        tableName: "contactos",
      },
    );

    await t.mutation(
      components.convex_sync_duck.convex_sync_duck.guardarCursorDelta,
      {
        tableName: "contactos",
        deltaCursor: "12345",
        rowsDelta: 10,
      },
    );

    const estado = await t.query(
      components.convex_sync_duck.convex_sync_duck.obtenerEstado,
      {
        tableName: "contactos",
      },
    );

    expect(estado).not.toBeNull();
    expect(estado?.deltaCursor).toBe("12345");
    expect(estado?.rowsApplied).toBe(10);
  });

  it("reiniciar snapshot", async () => {
    const t = convexTest(schema, modules);

    t.registerComponent("convex_sync_duck", schema, modules);

    await t.mutation(
      components.convex_sync_duck.convex_sync_duck.asegurarFila,
      {
        tableName: "contactos",
      },
    );

    await t.mutation(
      components.convex_sync_duck.convex_sync_duck.reiniciarSnapshot,
      {
        tableName: "contactos",
      },
    );

    const estado = await t.query(
      components.convex_sync_duck.convex_sync_duck.obtenerEstado,
      {
        tableName: "contactos",
      },
    );

    expect(estado).not.toBeNull();
    expect(estado?.snapshotEstado).toBe("pendiente");
    expect(estado?.snapshotCursor).toBe(null);
    expect(estado?.snapshotTs).toBe(null);
    expect(estado?.deltaCursor).toBe(null);
    expect(estado?.rowsApplied).toBe(0);
  });
});
