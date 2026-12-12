import { z } from "zod";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const defaults = {
  version: 1,
  recall: { budget: 800, maxBudget: 1200 },
  capture: { prompts: false, toolOutput: false },
  artifacts: { enabled: true, ttlDays: 7, maxBytes: 4194304 },
  filter: { backend: "builtin" },
  telemetry: false,
  network: false,
};
const schema = z
  .strictObject({
    version: z.literal(1),
    recall: z.strictObject({
      budget: z.int().min(100).max(1200),
      maxBudget: z.int().min(100).max(1200),
    }),
    capture: z.strictObject({
      prompts: z.literal(false),
      toolOutput: z.literal(false),
    }),
    artifacts: z.strictObject({
      enabled: z.boolean(),
      ttlDays: z.int().min(1).max(7),
      maxBytes: z.int().positive().max(4194304),
    }),
    filter: z.strictObject({
      backend: z.literal("builtin"),
    }),
    telemetry: z.literal(false),
    network: z.literal(false),
  })
  .refine((v) => v.recall.budget <= v.recall.maxBudget);
export function config(home: string) {
  const path = join(home, "config.json");
  const stat = statSync(path, { throwIfNoEntry: false });
  if (stat && stat.size > 16384) throw Error("Configuration too large");
  return schema.parse(stat ? JSON.parse(readFileSync(path, "utf8")) : defaults);
}
