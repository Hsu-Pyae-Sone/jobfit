import { activeModel, aiAvailable } from "@/lib/server/ai";
import { handle, json } from "@/lib/server/http";

export const GET = handle(async () => json({ aiConfigured: aiAvailable(), model: activeModel() }));
