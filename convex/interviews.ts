import { v } from "convex/values";
import { query, mutation, internalQuery, internalMutation } from "./_generated/server";
import type { MutationCtx } from "./_generated/server";
import { requireAuth } from "./lib/requireAuth";
import { requireCompany } from "./lib/requireCompany";

/** Fetch the interview a candidate token belongs to, or null. */
async function interviewForToken(ctx: MutationCtx, token: string) {
  return await ctx.db
    .query("interviews")
    .withIndex("by_token", (q) => q.eq("candidateToken", token))
    .unique();
}

export const getByCompany = query({
  args: { companyId: v.string() },
  returns: v.any(),
  handler: async (ctx, args) => {
    await requireCompany(ctx, args.companyId);
    return await ctx.db
      .query("interviews")
      .withIndex("by_company", (q) => q.eq("companyId", args.companyId))
      .order("desc")
      .collect();
  },
});

export const getById = query({
  args: { interviewId: v.id("interviews") },
  returns: v.any(),
  handler: async (ctx, args) => {
    await requireAuth(ctx);
    return await ctx.db.get(args.interviewId);
  },
});

export const getByToken = query({
  args: { token: v.string() },
  returns: v.any(),
  handler: async (ctx, args) => {
    return await ctx.db
      .query("interviews")
      .withIndex("by_token", (q) => q.eq("candidateToken", args.token))
      .unique();
  },
});

export const create = mutation({
  args: {
    companyId: v.string(),
    candidateName: v.string(),
    candidateEmail: v.string(),
    position: v.string(),
    scheduledAt: v.optional(v.number()),
    duration: v.optional(v.string()),
    notes: v.optional(v.string()),
  },
  returns: v.id("interviews"),
  handler: async (ctx, args) => {
    await requireCompany(ctx, args.companyId);
    const identity = await requireAuth(ctx);
    const now = Date.now();
    const token = crypto.randomUUID();

    return await ctx.db.insert("interviews", {
      ...args,
      createdBy: identity.subject,
      status: "scheduled",
      candidateToken: token,
      candidateConsented: false,
      createdAt: now,
      updatedAt: now,
    });
  },
});

export const update = mutation({
  args: {
    interviewId: v.id("interviews"),
    /** Candidate-link callers authenticate with the interview token instead
     * of a session; recruiters omit it and must belong to the interview's company. */
    token: v.optional(v.string()),
    candidateName: v.optional(v.string()),
    candidateEmail: v.optional(v.string()),
    position: v.optional(v.string()),
    scheduledAt: v.optional(v.number()),
    duration: v.optional(v.string()),
    notes: v.optional(v.string()),
    transcript: v.optional(v.string()),
    candidateConsented: v.optional(v.boolean()),
    livekitRoomName: v.optional(v.string()),
    livekitStartedAt: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { interviewId, token, ...fields } = args;
    const doc = await ctx.db.get(interviewId);
    if (!doc) throw new Error("Interview not found");
    /** Fields a candidate-token caller may set: consent (the flow they are
     * in) and nothing else. Room names are server-derived — a candidate
     * must not point their interview at another interview's LiveKit room
     * and then request a token for it. */
    const CANDIDATE_FIELDS = new Set(["candidateConsented"]);
    if (token) {
      if (doc.candidateToken !== token) {
        throw new Error("Invalid interview token");
      }
      for (const k of Object.keys(fields)) {
        if (!CANDIDATE_FIELDS.has(k)) {
          throw new Error(`Forbidden: candidates cannot set ${k}`);
        }
      }
      if (doc.livekitRoomName === undefined) {
        fields.livekitRoomName = `interview-${doc._id}`;
      }
    } else {
      await requireCompany(ctx, doc.companyId);
    }
    const updates: Record<string, unknown> = { updatedAt: Date.now() };
    for (const [k, val] of Object.entries(fields)) {
      if (val !== undefined) updates[k] = val;
    }
    await ctx.db.patch(interviewId, updates);
    return null;
  },
});

/** Status patch for trusted server-side callers (actions, schedulers).
 * Not callable from clients. */
export const internalUpdateStatus = internalMutation({
  args: {
    interviewId: v.id("interviews"),
    status: v.union(
      v.literal("scheduled"),
      v.literal("in_progress"),
      v.literal("completed"),
      v.literal("cancelled")
    ),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await ctx.db.patch(args.interviewId, {
      status: args.status,
      updatedAt: Date.now(),
    });
    return null;
  },
});

export const updateStatus = mutation({
  args: {
    interviewId: v.id("interviews"),
    status: v.union(
      v.literal("scheduled"),
      v.literal("in_progress"),
      v.literal("completed"),
      v.literal("cancelled")
    ),
    /** Candidate-link callers authenticate with the interview token instead
     * of a session; recruiters omit it and must be signed in. */
    token: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    if (args.token) {
      const doc = await interviewForToken(ctx, args.token);
      if (!doc || doc._id !== args.interviewId) {
        throw new Error("Invalid interview token");
      }
    } else {
      await requireAuth(ctx);
    }
    await ctx.db.patch(args.interviewId, {
      status: args.status,
      updatedAt: Date.now(),
    });
    return null;
  },
});

/** Score patch for trusted server-side callers (the live chunk analyzer).
 * Not callable from clients. */
export const internalUpdateScores = internalMutation({
  args: {
    interviewId: v.id("interviews"),
    latestScores: v.object({
      speech: v.number(),
      timing: v.number(),
      flow: v.number(),
      linguistic: v.number(),
    }),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await ctx.db.patch(args.interviewId, {
      latestScores: args.latestScores,
      updatedAt: Date.now(),
    });
    return null;
  },
});

/** Lookup used by the AssemblyAI token HTTP route. Not callable from clients. */
export const getForTranscription = internalQuery({
  args: { interviewId: v.string() },
  returns: v.union(
    v.object({
      status: v.union(
        v.literal("scheduled"),
        v.literal("in_progress"),
        v.literal("completed"),
        v.literal("cancelled")
      ),
      candidateToken: v.string(),
    }),
    v.null()
  ),
  handler: async (ctx, args) => {
    const interviewId = ctx.db.normalizeId("interviews", args.interviewId);
    if (!interviewId) return null;
    const interview = await ctx.db.get(interviewId);
    if (!interview) return null;
    return {
      status: interview.status,
      candidateToken: interview.candidateToken,
    };
  },
});

/** Interview row used to authorize LiveKit and Deepgram tokens. */
export const getForMediaAccess = internalQuery({
  args: {
    interviewId: v.optional(v.string()),
    candidateToken: v.optional(v.string()),
  },
  returns: v.union(
    v.null(),
    v.object({
      interviewId: v.string(),
      companyId: v.string(),
      roomName: v.string(),
      storedRoomName: v.union(v.string(), v.null()),
    })
  ),
  handler: async (ctx, args) => {
    let interview = null;
    if (args.candidateToken) {
      interview = await ctx.db
        .query("interviews")
        .withIndex("by_token", (q) => q.eq("candidateToken", args.candidateToken))
        .unique();
      if (interview && args.interviewId && interview._id !== args.interviewId) {
        return null;
      }
    } else if (args.interviewId) {
      const interviewId = ctx.db.normalizeId("interviews", args.interviewId);
      if (!interviewId) return null;
      interview = await ctx.db.get(interviewId);
    }
    if (!interview) return null;
    if (interview.status !== "scheduled" && interview.status !== "in_progress") {
      return null;
    }
    return {
      interviewId: interview._id,
      companyId: interview.companyId,
      roomName: `interview-${interview._id}`,
      storedRoomName: interview.livekitRoomName ?? null,
    };
  },
});

export const getCompanyIdForUser = internalQuery({
  args: { userId: v.string() },
  returns: v.union(v.string(), v.null()),
  handler: async (ctx, args) => {
    const profile = await ctx.db
      .query("profiles")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();
    return profile?.company_id ?? null;
  },
});
