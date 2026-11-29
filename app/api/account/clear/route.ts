import { getAuth } from "@/lib/auth/server";
import { getDb } from "@/lib/db";
import { clearErrorResponse, handleClear } from "@/lib/account/clear";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    return await handleClear(await getDb(), await getAuth(), request);
  } catch {
    return clearErrorResponse();
  }
}
