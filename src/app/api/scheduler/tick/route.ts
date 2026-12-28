import { errorResponse, handleRoute, immutableResponse, jsonResponse } from "@/lib/http";
import { schedulerSecret } from "@/lib/config";
import { runSchedulerTick } from "@/lib/scheduler";

export const dynamic = "force-dynamic";

const ALLOWED = ["POST"];

/**
 * POST /api/scheduler/tick — executes every schedule whose next_run_at is
 * due, capped at 25 claimed runs per tick. PUBLIC BY DESIGN (unless
 * FLOWLOCK_SCHEDULER_SECRET is set, which requires `Authorization: Bearer
 * <secret>`): a tick can only fire schedules that were ALREADY due — claims
 * are atomic per row, so an outside caller can never create extra runs or
 * run someone else's workflow early. It is an external cron's entry point;
 * see README ("24/7 listening").
 */
export async function POST(request: Request): Promise<Response> {
  return handleRoute(async () => {
    const secret = schedulerSecret();
    if (secret !== undefined) {
      const header = request.headers.get("authorization") ?? "";
      if (header !== `Bearer ${secret}`) {
        return errorResponse(401, "scheduler authorization required");
      }
    }
    const result = await runSchedulerTick();
    return jsonResponse(result);
  });
}

export async function GET(): Promise<Response> {
  return immutableResponse(ALLOWED);
}

export async function PATCH(): Promise<Response> {
  return immutableResponse(ALLOWED);
}

export async function PUT(): Promise<Response> {
  return immutableResponse(ALLOWED);
}

export async function DELETE(): Promise<Response> {
  return immutableResponse(ALLOWED);
}
