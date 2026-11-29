import { z } from "zod";

export const reportDashboardInputSchema = z.object({ name: z.string().trim().min(1).max(50) }).strict();
