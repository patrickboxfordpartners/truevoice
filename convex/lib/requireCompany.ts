import type { QueryCtx, MutationCtx } from "../_generated/server";
import { getAuthUserId } from "@convex-dev/auth/server";

/**
 * Tenant isolation: the caller must be signed in AND their profile's
 * company must match the companyId the function was called with.
 *
 * Convex function args are client-supplied, so a bare requireAuth only
 * proves someone is logged in — every companyId in the app is therefore
 * attacker-chosen until checked here. For queries and mutations (actions
 * have no ctx.db; resolve the caller's company through a query instead).
 * Throws:
 *   "Unauthenticated" — no session
 *   "Forbidden: not a member of this company" — session belongs to another
 *     tenant (or the profile has no company yet, e.g. mid-onboarding)
 */
export async function requireCompany(
  ctx: QueryCtx | MutationCtx,
  companyId: string,
): Promise<{ userId: string; companyId: string }> {
  const userId = await getAuthUserId(ctx);
  if (!userId) throw new Error("Unauthenticated");

  const profile = await ctx.db
    .query("profiles")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .unique();

  const own = profile?.company_id ? String(profile.company_id) : null;
  if (!own || own !== companyId) {
    throw new Error("Forbidden: not a member of this company");
  }
  return { userId, companyId: own };
}

/**
 * Tenant isolation for document-id references: the document named by a
 * client-supplied id must belong to the company requireCompany just
 * verified. Pass the target's stored companyId (or undefined when the
 * document is missing) and the already-checked companyId.
 */
export function assertDocCompany(
  docCompanyId: string | undefined,
  companyId: string,
): void {
  if (docCompanyId !== companyId) {
    throw new Error("Forbidden: document belongs to another company");
  }
}
