import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  contactos: defineTable({
    name: v.string(),
    tenantId: v.string(),
    email: v.string(),
    phone: v.string(),
    address: v.string(),
    city: v.string(),
    state: v.string(),
    zip: v.string(),
    country: v.string(),
    createdAt: v.number(),
  }),

  AtributesTypes: defineTable({
    name: v.string(),
    tenantId: v.string(),
    tipo: v.union(
      v.literal("text"),
      v.literal("number"),
      v.literal("date"),
      v.literal("boolean"),
    ),
  }),

  contactAtributes: defineTable({
    contactId: v.id("contactos"),
    attributeId: v.id("AtributesTypes"),
    value: v.string(),
    tenantId: v.string(),
    createdAt: v.number(),
  }),

  messages: defineTable({
    contactId: v.id("contactos"),
    body: v.string(),
    createdAt: v.number(),
    tenantId: v.string(),
  }),
});
