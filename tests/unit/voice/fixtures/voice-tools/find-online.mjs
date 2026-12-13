import { z } from "zod";

export const inputSchema = z
  .object({
    query: z.string(),
    max_results: z.number().int().min(1).max(10).default(5),
  })
  .strict();

export async function execute({ query, max_results }, context) {
  context.log(`searching for ${query}`);
  return { message: `Found results for "${query}" (max ${max_results})` };
}
