import { mutation } from "./_generated/server";
import type { MutationCtx } from "./_generated/server";
import type { Id, TableNames } from "./_generated/dataModel";

// Cantidades a generar.
const CONTACTOS = 500;
const MENSAJES = 2000;
const TIPOS_ATRIBUTO = 5;
const CONTACT_ATRIBUTES = 1000;

// Distribuimos todo entre estos tenants (round-robin).
const TENANTS = ["inmob1", "inmob2", "inmob3"];

const CIUDADES = [
  "Mar del Plata",
  "Buenos Aires",
  "Córdoba",
  "Rosario",
  "La Plata",
];

const ATRIBUTOS: { name: string; tipo: "text" | "number" | "date" | "boolean" }[] = [
  { name: "Presupuesto", tipo: "number" },
  { name: "Zona de interés", tipo: "text" },
  { name: "Fecha de contacto", tipo: "date" },
  { name: "Cliente activo", tipo: "boolean" },
  { name: "Cantidad de ambientes", tipo: "number" },
];

const CUERPOS_MENSAJE = [
  "Hola, quería consultar por una propiedad",
  "Buenas, ¿tienen algo en Palermo?",
  "¿Sigue disponible el departamento?",
  "Me interesa coordinar una visita",
  "¿Aceptan financiación?",
];

// Idempotencia: borramos todas las filas de la tabla antes de reinsertar,
// así correr el seed varias veces no duplica datos.
async function limpiarTabla(ctx: MutationCtx, tabla: TableNames) {
  const docs = await ctx.db.query(tabla).collect();
  for (const doc of docs) {
    await ctx.db.delete(doc._id);
  }
}

// Genera un valor (siempre string) acorde al tipo del atributo.
function valorPorTipo(tipo: string, index: number, now: number) {
  switch (tipo) {
    case "number":
      return String(1000 * (index + 1));
    case "boolean":
      return index % 2 === 0 ? "true" : "false";
    case "date":
      return new Date(now - index * 86_400_000).toISOString();
    default:
      return `Valor ${index + 1}`;
  }
}

export const run = mutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();

    // 1. Limpiar todo para que el seed sea idempotente.
    await limpiarTabla(ctx, "contactAtributes");
    await limpiarTabla(ctx, "messages");
    await limpiarTabla(ctx, "contactos");
    await limpiarTabla(ctx, "AtributesTypes");

    // 2. Contactos (500) repartidos entre los tenants.
    const contactos: { id: Id<"contactos">; tenantId: string }[] = [];
    for (let i = 0; i < CONTACTOS; i++) {
      const tenantId = TENANTS[i % TENANTS.length];
      const id = await ctx.db.insert("contactos", {
        name: `Contacto ${i + 1}`,
        tenantId,
        email: `contacto${i + 1}@example.com`,
        phone: `11${String(i + 1).padStart(8, "0")}`,
        address: `Calle ${i + 1}`,
        city: CIUDADES[i % CIUDADES.length],
        state: "Buenos Aires",
        zip: String(7600 + (i % 100)),
        country: "Argentina",
        createdAt: now,
      });
      contactos.push({ id, tenantId });
    }

    // 3. Tipos de atributo (5) repartidos entre los tenants.
    const tiposAtributo: {
      id: Id<"AtributesTypes">;
      tenantId: string;
      tipo: string;
    }[] = [];
    for (let i = 0; i < TIPOS_ATRIBUTO; i++) {
      const def = ATRIBUTOS[i % ATRIBUTOS.length];
      const tenantId = TENANTS[i % TENANTS.length];
      const id = await ctx.db.insert("AtributesTypes", {
        name: def.name,
        tenantId,
        tipo: def.tipo,
      });
      tiposAtributo.push({ id, tenantId, tipo: def.tipo });
    }

    // 4. contactAtributes (1000): cada uno usa un contacto y un tipo de
    //    atributo del MISMO tenant para mantener coherencia.
    for (let i = 0; i < CONTACT_ATRIBUTES; i++) {
      const contacto = contactos[i % contactos.length];
      const tiposDelTenant = tiposAtributo.filter(
        (t) => t.tenantId === contacto.tenantId,
      );
      const tipo = tiposDelTenant[i % tiposDelTenant.length];
      await ctx.db.insert("contactAtributes", {
        contactId: contacto.id,
        attributeId: tipo.id,
        value: valorPorTipo(tipo.tipo, i, now),
        tenantId: contacto.tenantId,
        createdAt: now,
      });
    }

    // 5. Mensajes (2000) ligados a contactos (mismo tenant del contacto).
    for (let i = 0; i < MENSAJES; i++) {
      const contacto = contactos[i % contactos.length];
      await ctx.db.insert("messages", {
        contactId: contacto.id,
        body: `${CUERPOS_MENSAJE[i % CUERPOS_MENSAJE.length]} (#${i + 1})`,
        tenantId: contacto.tenantId,
        createdAt: now,
      });
    }

    return {
      mensaje: "Seed completado",
      contactos: contactos.length,
      tiposAtributo: tiposAtributo.length,
      contactAtributes: CONTACT_ATRIBUTES,
      mensajes: MENSAJES,
      tenants: TENANTS,
    };
  },
});
