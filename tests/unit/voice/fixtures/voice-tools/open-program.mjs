import { z } from "zod";

export const inputSchema = z
  .object({
    program: z.string(),
  })
  .strict();

export async function execute({ program }, context) {
  context.log(`requested ${program}`);
  return { message: `Opened ${program}` };
}
