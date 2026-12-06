/// <reference types="vite/client" />
// Security tests for the unauthenticated-mutation closures (audit P1 #2–4).
// Run with: bun x vitest run -c vitest.convex.config.ts
import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

const COMPANY = "company-a";
const OTHER_COMPANY = "company-b";
const TOKEN = "candidate-token-123";
const OTHER_TOKEN = "candidate-token-456";

async function withInterview(t = convexTest(schema, modules)) {
  const interviewId = await t.run(async (ctx) => {
    return await ctx.db.insert("interviews", {
      companyId: COMPANY,
      createdBy: "user-1",
      candidateName: "Casey Candidate",
      candidateEmail: "casey@example.com",
      position: "Engineer",
      status: "scheduled",
      candidateToken: TOKEN,
      candidateConsented: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  });
  const questionId = await t.run(async (ctx) => {
    return await ctx.db.insert("interview_questions", {
      text: "Tell us about your last project.",
      position: 1,
      category: "behavioral",
      companyId: COMPANY,
      isActive: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  });
  // a different interview in a different tenant, with its own valid token
  const otherInterviewId = await t.run(async (ctx) => {
    return await ctx.db.insert("interviews", {
      companyId: OTHER_COMPANY,
      createdBy: "user-2",
      candidateName: "Other Candidate",
      candidateEmail: "other@example.com",
      position: "Designer",
      status: "scheduled",
      candidateToken: OTHER_TOKEN,
      candidateConsented: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  });
  return { t, interviewId, questionId, otherInterviewId };
}

describe("interviews.updateStatus", () => {
  test("rejects an unauthenticated caller with no token", async () => {
    const { t, interviewId } = await withInterview();
    await expect(
      t.mutation(api.interviews.updateStatus, { interviewId, status: "cancelled" }),
    ).rejects.toThrow(/Unauthenticated/);
    const doc = await t.run((ctx) => ctx.db.get(interviewId));
    expect(doc?.status).toBe("scheduled");
  });

  test("accepts the interview's own candidate token", async () => {
    const { t, interviewId } = await withInterview();
    await t.mutation(api.interviews.updateStatus, {
      interviewId, status: "completed", token: TOKEN,
    });
    const doc = await t.run((ctx) => ctx.db.get(interviewId));
    expect(doc?.status).toBe("completed");
  });

  test("rejects a wrong token", async () => {
    const { t, interviewId } = await withInterview();
    await expect(
      t.mutation(api.interviews.updateStatus, { interviewId, status: "completed", token: "nope" }),
    ).rejects.toThrow(/Invalid interview token/);
  });

  test("rejects another interview's valid token", async () => {
    const { t, interviewId } = await withInterview();
    await expect(
      t.mutation(api.interviews.updateStatus, {
        interviewId, status: "cancelled", token: OTHER_TOKEN,
      }),
    ).rejects.toThrow(/Invalid interview token/);
    const doc = await t.run((ctx) => ctx.db.get(interviewId));
    expect(doc?.status).toBe("scheduled");
  });

  test("an authenticated session can update without a token", async () => {
    const { t, interviewId } = await withInterview();
    await t.withIdentity({ subject: "user-1" }).mutation(
      api.interviews.updateStatus, { interviewId, status: "in_progress" },
    );
    const doc = await t.run((ctx) => ctx.db.get(interviewId));
    expect(doc?.status).toBe("in_progress");
  });
});

describe("internal score/status mutations", () => {
  test("internalUpdateScores writes scores (internal-only surface)", async () => {
    const { t, interviewId } = await withInterview();
    await t.mutation(internal.interviews.internalUpdateScores, {
      interviewId,
      latestScores: { speech: 80, timing: 70, flow: 90, linguistic: 60 },
    });
    const doc = await t.run((ctx) => ctx.db.get(interviewId));
    expect(doc?.latestScores).toEqual({ speech: 80, timing: 70, flow: 90, linguistic: 60 });
  });
});

describe("mutations.createCandidateResponse", () => {
  test("requires the interview token", async () => {
    const { t, interviewId, questionId } = await withInterview();
    await expect(
      t.mutation(api.mutations.createCandidateResponse, {
        interviewId: interviewId as string,
        questionId,
        candidateId: interviewId as string,
        token: "forged",
      }),
    ).rejects.toThrow(/Invalid interview token/);
  });

  test("rejects another interview's valid token", async () => {
    const { t, interviewId, questionId } = await withInterview();
    await expect(
      t.mutation(api.mutations.createCandidateResponse, {
        interviewId: interviewId as string,
        questionId,
        candidateId: interviewId as string,
        token: OTHER_TOKEN,
      }),
    ).rejects.toThrow(/Invalid interview token/);
    const rows = await t.run((ctx) => ctx.db.query("candidate_responses").collect());
    expect(rows).toHaveLength(0);
  });

  test("stores the response under the interview's company, not the caller's", async () => {
    const { t, interviewId, questionId } = await withInterview();
    const id = await t.mutation(api.mutations.createCandidateResponse, {
      interviewId: interviewId as string,
      questionId,
      candidateId: interviewId as string,
      token: TOKEN,
      duration: 30,
    });
    const row = await t.run((ctx) => ctx.db.get(id));
    expect(row?.companyId).toBe(COMPANY);
    expect(row?.companyId).not.toBe(OTHER_COMPANY);
  });
});

describe("clearDemoData", () => {
  test("is disabled unless ALLOW_SEED=true", async () => {
    const { t } = await withInterview();
    const prev = process.env.ALLOW_SEED;
    delete process.env.ALLOW_SEED;
    try {
      await expect(
        t.mutation(api.clearDemoData.clearDemoData, { companyId: COMPANY }),
      ).rejects.toThrow(/disabled/);
    } finally {
      if (prev !== undefined) process.env.ALLOW_SEED = prev;
    }
  });
});
