import { getAuth } from "@/lib/auth/server";
import { getDb } from "@/lib/db";
import { handleImport, importErrorResponse } from "@/lib/import/http";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    return await handleImport(await getDb(), await getAuth(), request);
  } catch {
    return importErrorResponse();
  }
}
