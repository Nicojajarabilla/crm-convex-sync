"use node";

import { action } from "./_generated/server";
import type { ActionCtx } from "./_generated/server";
import { components } from "./_generated/api";
import { v } from "convex/values";
import { DuckDBInstance } from "@duckdb/node-api";

type Row = Record<string, unknown>;
type RowsByTable = Record<string, Row[]>;
type DuckDBBindableValue = null | boolean | number | bigint | string;
type DuckDBConnection = Awaited<ReturnType<DuckDBInstance["connect"]>>;

// ===========================================================================
// DESTINO: DuckDB local o MotherDuck.
// Se resuelve desde la config del componente (setConfig); si no hay config,
// cae a las env vars. Con MOTHERDUCK_TOKEN presente, el destino es MotherDuck
// (string de conexión "md:<db>"); si no, archivo DuckDB local.
// ===========================================================================

type Destino = {
  // Clave estable para cachear la conexión (cambia si cambia el destino).
  clave: string;
  // Path local ("./local.duckdb") o string MotherDuck ("md:<db>").
  conexion: string;
  // Opciones de DuckDBInstance.create (token de MotherDuck si aplica).
  opciones: Record<string, string>;
  etiqueta: string;
};

async function resolverDestino(ctx: ActionCtx): Promise<Destino> {
  const config = await ctx.runQuery(
    components.convex_sync_duck.convex_sync_duck.obtenerConfig,
    {},
  );

  const motherduckToken =
    config?.motherduckToken ?? process.env.MOTHERDUCK_TOKEN ?? null;
  const destino =
    config?.destino ?? (motherduckToken ? "motherduck" : "duckdb");

  if (destino === "motherduck") {
    if (!motherduckToken) {
      throw new Error(
        "Destino motherduck sin token: corré setConfig:run con MOTHERDUCK_TOKEN",
      );
    }
    const db = config?.motherduckDb ?? process.env.MOTHERDUCK_DB ?? "crm_sync";
    return {
      clave: `md:${db}:${motherduckToken.slice(-6)}`,
      conexion: `md:${db}`,
      opciones: { motherduck_token: motherduckToken },
      etiqueta: `MotherDuck (${db})`,
    };
  }

  const path =
    config?.duckdbPath ?? process.env.DUCKDB_PATH ?? "./local.duckdb";
  return {
    clave: `duckdb:${path}`,
    conexion: path,
    opciones: {},
    etiqueta: `DuckDB local (${path})`,
  };
}

// Conexión DuckDB COMPARTIDA a nivel de módulo (una por destino).
// Abrir un `DuckDBInstance` nuevo por cada llamada/página dejaba muchos handles
// abiertos sobre el MISMO archivo persistente, lo que corrompía el índice ART
// de la PRIMARY KEY ("node without metadata in ARTOperator::Insert"). Con una
// única instancia/conexión reutilizada por destino evitamos ese problema.
const conexionesPorDestino = new Map<string, Promise<DuckDBConnection>>();

async function obtenerConexion(ctx: ActionCtx): Promise<DuckDBConnection> {
  const destino = await resolverDestino(ctx);
  let promesa = conexionesPorDestino.get(destino.clave);
  if (!promesa) {
    console.log(`[duckWriter] abriendo conexión a ${destino.etiqueta}`);
    promesa = (async () => {
      const instance = await DuckDBInstance.create(
        destino.conexion,
        destino.opciones,
      );
      return await instance.connect();
    })();
    conexionesPorDestino.set(destino.clave, promesa);
    // Si la conexión falla (ej: MotherDuck caído), no cacheamos la promesa
    // rota: el próximo intento reintenta desde cero.
    promesa.catch(() => conexionesPorDestino.delete(destino.clave));
  }
  return promesa;
}

// Deduplica filas por `_id` quedándose con la ÚLTIMA aparición (la más reciente
// dentro del lote). Esto es CLAVE: `document_deltas` puede traer el mismo `_id`
// varias veces si cambió varias veces desde el cursor, y hacer `ON CONFLICT`
// repetido sobre la misma clave en un mismo batch dispara el bug del índice ART
// en DuckDB. Aplicando una sola vez por `_id` el estado final es idéntico.
function dedupePorId(rows: Row[]): Row[] {
  const porId = new Map<string, Row>();
  const sinId: Row[] = [];
  for (const row of rows) {
    const id = row["_id"];
    if (id === undefined || id === null) {
      sinId.push(row);
      continue;
    }
    porId.set(String(id), row);
  }
  return [...porId.values(), ...sinId];
}

function quoteIdentifier(identifier: string) {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function isRow(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeRows(rows: unknown): RowsByTable {
  if (!isRow(rows)) {
    throw new Error("rows debe ser un objeto con arrays por tabla");
  }

  const normalized: RowsByTable = {};

  for (const [tableName, tableRows] of Object.entries(rows)) {
    if (!Array.isArray(tableRows)) {
      throw new Error(`La tabla ${tableName} debe tener un array de filas`);
    }

    normalized[tableName] = tableRows.map((row, index) => {
      if (!isRow(row)) {
        throw new Error(`Fila inválida en ${tableName}[${index}]`);
      }
      return row;
    });
  }

  return normalized;
}

function collectColumns(rows: Row[]) {
  const columns: string[] = [];
  const seen = new Set<string>();

  for (const row of rows) {
    for (const column of Object.keys(row)) {
      if (!seen.has(column)) {
        seen.add(column);
        columns.push(column);
      }
    }
  }

  return columns;
}

function sqlTypeForValue(value: unknown) {
  if (typeof value === "number") {
    return Number.isInteger(value) ? "BIGINT" : "DOUBLE";
  }
  if (typeof value === "boolean") {
    return "BOOLEAN";
  }
  return "VARCHAR";
}

function sqlTypeForColumn(rows: Row[], column: string) {
  const value = rows.find(
    (row) => row[column] !== null && row[column] !== undefined,
  )?.[column];
  return sqlTypeForValue(value);
}

function normalizeValue(value: unknown): DuckDBBindableValue {
  if (value === undefined) {
    return null;
  }
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return value;
  }
  if (typeof value === "object" && value !== null) {
    return JSON.stringify(value);
  }
  return String(value);
}

async function tablaExiste(
  connection: Awaited<ReturnType<DuckDBInstance["connect"]>>,
  tableName: string,
) {
  const reader = await connection.runAndReadAll(
    `SELECT count(*) AS c FROM information_schema.tables WHERE table_name = '${tableName.replaceAll("'", "''")}'`,
  );
  return Number(reader.getRowObjects()[0]["c"] ?? 0) > 0;
}

async function columnasDeTabla(
  connection: Awaited<ReturnType<DuckDBInstance["connect"]>>,
  tableName: string,
) {
  const reader = await connection.runAndReadAll(
    `DESCRIBE ${quoteIdentifier(tableName)}`,
  );
  return reader.getRowObjects().map((row) => String(row["column_name"]));
}

export const escribrirTable = action({
  args: {
    rows: v.any(),
    snapshots: v.any(),
  },
  handler: async (ctx, args) => {
    const rowsByTable = normalizeRows(args.rows);
    const connection = await obtenerConexion(ctx);
    const result: Record<string, unknown[]> = {};

    for (const [tableName, tableRows] of Object.entries(rowsByTable)) {
      const quotedTableName = quoteIdentifier(tableName);

      // el snapshot inicial corre UNA sola vez por tabla.
      // Si la tabla ya existe, significa que ya hicimos el snapshot antes,
      // así que NO dropeamos ni reescribimos: los deltas se encargan de
      // mantenerla al día. Solo dropeamos/creamos en el primer snapshot.
      const isExisting = await tablaExiste(connection, tableName);
      if (isExisting) {
        console.log(`[${tableName}] snapshot ya aplicado antes, se omite`);
        const totalRows = await connection.runAndReadAll(
          `SELECT COUNT(*) AS total FROM ${quotedTableName}`,
        );
        result[tableName] = [
          Number(totalRows.getRowObjects()[0]["total"] ?? 0),
        ];
        continue;
      }

      const columns = collectColumns(tableRows);
      if (columns.length === 0) {
        result[tableName] = [];
        continue;
      }

      const columnDefinitions = columns
        .map((column) => {
          const primaryKey = column === "_id" ? " PRIMARY KEY" : "";
          return `${quoteIdentifier(column)} ${sqlTypeForColumn(tableRows, column)}${primaryKey}`;
        })
        .join(", ");

      await connection.run(
        `CREATE TABLE ${quotedTableName} (${columnDefinitions})`,
      );

      const quotedColumns = columns.map(quoteIdentifier).join(", ");
      const placeholders = columns
        .map((_, index) => `$${index + 1}`)
        .join(", ");
      const prepared = await connection.prepare(
        `INSERT INTO ${quotedTableName} (${quotedColumns}) VALUES (${placeholders})`,
      );

      for (const row of tableRows) {
        prepared.bind(columns.map((column) => normalizeValue(row[column])));
        await prepared.run();
      }

      const totalRows = await connection.runAndReadAll(
        `SELECT COUNT(*) AS total FROM ${quotedTableName}`,
      );
      result[tableName] = [Number(totalRows.getRowObjects()[0]["total"] ?? 0)];
    }

    return result;
  },
});

// Aplica inserts/updates (upserts) en DuckDB de forma genérica e idempotente.
export const aplicarUpserts = action({
  args: {
    upserts: v.any(),
  },
  handler: async (ctx, args) => {
    const upsertsByTable = normalizeRows(args.upserts);
    const connection = await obtenerConexion(ctx);
    const result: Record<string, number> = {};

    for (const [tableName, tableRowsRaw] of Object.entries(upsertsByTable)) {
      // Dedup por _id: una sola escritura por documento dentro del lote.
      const tableRows = dedupePorId(tableRowsRaw);
      if (tableRows.length === 0) {
        result[tableName] = 0;
        continue;
      }

      const quotedTableName = quoteIdentifier(tableName);

      if (!(await tablaExiste(connection, tableName))) {
        const columns = collectColumns(tableRows);
        const columnDefinitions = columns
          .map((column) => {
            const primaryKey = column === "_id" ? " PRIMARY KEY" : "";
            return `${quoteIdentifier(column)} ${sqlTypeForColumn(tableRows, column)}${primaryKey}`;
          })
          .join(", ");
        await connection.run(
          `CREATE TABLE ${quotedTableName} (${columnDefinitions})`,
        );
      }

      const columns = await columnasDeTabla(connection, tableName);
      const quotedColumns = columns.map(quoteIdentifier).join(", ");
      const placeholders = columns
        .map((_, index) => `$${index + 1}`)
        .join(", ");
      const setClause = columns
        .filter((column) => column !== "_id")
        .map(
          (column) =>
            `${quoteIdentifier(column)} = excluded.${quoteIdentifier(column)}`,
        )
        .join(", ");
      const onConflict = setClause
        ? `DO UPDATE SET ${setClause}`
        : "DO NOTHING";

      const prepared = await connection.prepare(
        `INSERT INTO ${quotedTableName} (${quotedColumns}) VALUES (${placeholders}) ` +
          `ON CONFLICT (${quoteIdentifier("_id")}) ${onConflict}`,
      );

      // Todo el lote de la tabla en UNA transacción: o entra completo o no
      // entra nada. Así el cursor sólo avanza sobre un batch ya commiteado.
      let aplicadas = 0;
      await connection.run("BEGIN TRANSACTION");
      try {
        for (const row of tableRows) {
          prepared.bind(columns.map((column) => normalizeValue(row[column])));
          await prepared.run();
          aplicadas += 1;
          console.log(`[${tableName}] UPSERT _id=${String(row["_id"] ?? "?")}`);
        }
        await connection.run("COMMIT");
      } catch (error) {
        await connection.run("ROLLBACK");
        throw error;
      }

      result[tableName] = aplicadas;
    }

    return result;
  },
});

// Aplica borrados en DuckDB de forma genérica.
export const eliminarFilas = action({
  args: {
    deletes: v.any(),
  },
  handler: async (ctx, args) => {
    if (!isRow(args.deletes)) {
      throw new Error("deletes debe ser un objeto { tabla: string[] }");
    }

    const connection = await obtenerConexion(ctx);
    const result: Record<string, number> = {};

    for (const [tableName, idsRaw] of Object.entries(args.deletes)) {
      if (!Array.isArray(idsRaw)) {
        throw new Error(`Los _id de ${tableName} deben venir en un array`);
      }
      // Dedup de ids: borrar dos veces el mismo _id no aporta nada.
      const ids = [...new Set(idsRaw.map((id) => String(id)))];
      if (ids.length === 0) {
        result[tableName] = 0;
        continue;
      }

      // Si la tabla todavía no existe (p. ej. delete antes que cualquier
      // upsert), no hay nada que borrar: el _id no está en el destino.
      if (!(await tablaExiste(connection, tableName))) {
        result[tableName] = 0;
        continue;
      }

      const quotedTableName = quoteIdentifier(tableName);
      const prepared = await connection.prepare(
        `DELETE FROM ${quotedTableName} WHERE ${quoteIdentifier("_id")} = $1`,
      );

      let borradas = 0;
      await connection.run("BEGIN TRANSACTION");
      try {
        for (const id of ids) {
          prepared.bind([id]);
          await prepared.run();
          borradas += 1;
          console.log(`[${tableName}] DELETE _id=${id}`);
        }
        await connection.run("COMMIT");
      } catch (error) {
        await connection.run("ROLLBACK");
        throw error;
      }

      result[tableName] = borradas;
    }

    return result;
  },
});

// Verificación: cuenta las filas REALES en cada tabla de DuckDB.
// Sirve para comparar contra los conteos de Convex y confirmar consistencia.
export const contarFilas = action({
  args: {
    tableNames: v.array(v.string()),
  },
  handler: async (ctx, args) => {
    const connection = await obtenerConexion(ctx);
    const result: Record<string, number> = {};

    for (const tableName of args.tableNames) {
      const quotedTableName = quoteIdentifier(tableName);

      // Si la tabla no existe todavía, devolvemos -1 para distinguirlo de 0.
      if (!(await tablaExiste(connection, tableName))) {
        result[tableName] = -1;
        continue;
      }

      const reader = await connection.runAndReadAll(
        `SELECT COUNT(*) AS total FROM ${quotedTableName}`,
      );
      result[tableName] = Number(reader.getRowObjects()[0]["total"] ?? 0);
    }

    return result;
  },
});

// Dropea tablas del destino. Se usa en el reset para forzar un re-snapshot
// limpio (simula que alguien borró la tabla destino a mano).

// export const dropTablas = action({
//   args: {
//     tableNames: v.array(v.string()),
//   },
//   handler: async (_ctx, args) => {
//     const connection = await obtenerConexion();
//     const result: Record<string, boolean> = {};

//     for (const tableName of args.tableNames) {
//       await connection.run(
//         `DROP TABLE IF EXISTS ${quoteIdentifier(tableName)}`,
//       );
//       console.log(`[${tableName}] tabla destino dropeada`);
//       result[tableName] = true;
//     }

//     return result;
//   },
// });
