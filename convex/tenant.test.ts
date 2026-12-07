/// <reference types="vite/client" />
// Tenant isolation tests (audit P1 #1): a signed-in user of company A must
// not read or write company B by passing B's companyId.
import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import { api } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

const COMPANY_A = "company-a";
const COMPANY_B = "company-b";

/** A signed-in member of COMPANY_A (subject format: <userId>|<sessionId>). */
async function memberOfCompanyA() {
  const t = convexTest(schema, modules);
  const profileId = await t.run(async (ctx) => {
    return await ctx.db.insert("profiles", {
      userId: "user-a",
      email: "a@example.com",
      role: "owner",
      company_id: COMPANY_A,
      has_completed_onboarding: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  });
  void profileId;
  return t.withIdentity({ subject: "user-a|session-1" });
}

describe("requireCompany: queries", () => {
  test("unauthenticated callers are rejected", async () => {
    const t = convexTest(schema, modules);
    await expect(
      t.query(api.queries.getCandidatesByCompany, { companyId: COMPANY_A }),
    ).rejects.toThrow(/Unauthenticated/);
  });

  test("a member of company A cannot query company B", async () => {
    const t = await memberOfCompanyA();
    await expect(
      t.query(api.queries.getCandidatesByCompany, { companyId: COMPANY_B }),
    ).rejects.toThrow(/Forbidden: not a member of this company/);
    await expect(
      t.query(api.queries.getQuestionsByCompany, { companyId: COMPANY_B, activeOnly: true }),
    ).rejects.toThrow(/Forbidden/);
  });

  test("a member of company A can query company A", async () => {
    const t = await memberOfCompanyA();
    const rows = await t.query(api.queries.getCandidatesByCompany, { companyId: COMPANY_A });
    expect(rows).toEqual([]);
  });

  test("a caller with no profile company (mid-onboarding) is rejected", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("profiles", {
        userId: "user-b",
        email: "b@example.com",
        role: "owner",
        has_completed_onboarding: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    });
    const noCompany = t.withIdentity({ subject: "user-b|session-1" });
    await expect(
      noCompany.query(api.queries.getCandidatesByCompany, { companyId: COMPANY_A }),
    ).rejects.toThrow(/Forbidden/);
  });
});

describe("requireCompany: mutations", () => {
  test("cross-tenant writes are rejected, same-tenant writes pass", async () => {
    const t = await memberOfCompanyA();
    await expect(
      t.mutation(api.mutations.logJoanActivity, {
        companyId: COMPANY_B,
        action: "sent_reminder",
        description: "tenant test",
        success: true,
      }),
    ).rejects.toThrow(/Forbidden/);

    await t.mutation(api.mutations.logJoanActivity, {
      companyId: COMPANY_A,
      action: "sent_reminder",
      description: "tenant test",
      success: true,
    });
    const rows = await t.run((ctx) => ctx.db.query("joan_activity").collect());
    expect(rows).toHaveLength(1);
    expect(rows[0].companyId).toBe(COMPANY_A);
  });

  test("upsertJoanSettings cannot target another company", async () => {
    const t = await memberOfCompanyA();
    const base = {
      autoRouting: true,
      autoActionItems: true,
      autoStageMovement: false,
      reminderTiming: "1hour",
      notificationPreference: "all",
    };
    await expect(
      t.mutation(api.mutations.upsertJoanSettings, { companyId: COMPANY_B, ...base }),
    ).rejects.toThrow(/Forbidden/);
  });
});

describe("requireCompany: document ownership (cross-tenant ids)", () => {
  test("saveEmailTemplate cannot patch another company's template", async () => {
    const t = await memberOfCompanyA();
    // a template that belongs to company B
    const foreignTemplate = await t.run(async (ctx) => {
      return await ctx.db.insert("email_templates", {
        companyId: COMPANY_B,
        name: "B's template",
        type: "custom",
        subject: "hi",
        body: "hello",
        isDefault: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      } as never);
    });
    await expect(
      t.mutation(api.mutations.saveEmailTemplate, {
        companyId: COMPANY_A,
        templateId: foreignTemplate,
        name: "stolen",
        type: "custom",
        subject: "no",
        body: "no",
        isDefault: false,
      } as never),
    ).rejects.toThrow(/Forbidden: document belongs to another company/);
  });

  test("interviews.update: token path accepts the interview's own token, session path enforces company", async () => {
    const t = convexTest(schema, modules);
    const interviewId = await t.run(async (ctx) => {
      return await ctx.db.insert("interviews", {
        companyId: COMPANY_A,
        createdBy: "user-a",
        candidateName: "Casey",
        candidateEmail: "c@example.com",
        position: "Engineer",
        status: "scheduled",
        candidateToken: "token-xyz",
        candidateConsented: true,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    });
    // unauthenticated + no token: rejected
    await expect(
      t.mutation(api.interviews.update, { interviewId, position: "Pirate" }),
    ).rejects.toThrow(/Unauthenticated/);
    // wrong token: rejected
    await expect(
      t.mutation(api.interviews.update, { interviewId, position: "Pirate", token: "wrong" }),
    ).rejects.toThrow(/Invalid interview token/);
    // own token: consent (the candidate flow) is allowed
    await t.mutation(api.interviews.update, { interviewId, candidateConsented: true, token: "token-xyz" });
    const doc = await t.run((ctx) => ctx.db.get(interviewId));
    expect(doc?.candidateConsented).toBe(true);
    // own token but a recruiter-only field: rejected, room names are server-derived
    await expect(
      t.mutation(api.interviews.update, { interviewId, livekitRoomName: "interview-victim", token: "token-xyz" }),
    ).rejects.toThrow(/Forbidden: candidates cannot set livekitRoomName/);
    await expect(
      t.mutation(api.interviews.update, { interviewId, position: "Pirate", token: "token-xyz" }),
    ).rejects.toThrow(/Forbidden: candidates cannot set position/);
    // member of company A, no token: allowed (same instance, switched identity)
    const profileId = await t.run(async (ctx) => {
      return await ctx.db.insert("profiles", {
        userId: "user-a", email: "a@example.com", role: "owner",
        company_id: COMPANY_A, has_completed_onboarding: true,
        createdAt: Date.now(), updatedAt: Date.now(),
      });
    });
    void profileId;
    const member = t.withIdentity({ subject: "user-a|session-1" });
    await member.mutation(api.interviews.update, { interviewId, position: "Staff" });
    // member of company A trying to touch company B's interview: rejected
    const foreignInterview = await t.run(async (ctx) => {
      return await ctx.db.insert("interviews", {
        companyId: COMPANY_B, createdBy: "user-b", candidateName: "Other",
        candidateEmail: "o@example.com", position: "Designer", status: "scheduled",
        candidateToken: "token-b", candidateConsented: true,
        createdAt: Date.now(), updatedAt: Date.now(),
      });
    });
    await expect(
      member.mutation(api.interviews.update, { interviewId: foreignInterview, position: "Hacked" }),
    ).rejects.toThrow(/Forbidden: not a member of this company/);
  });
});
