/// <reference types="vite/client" />
// Automation-path tests (audit P1 #6-8): crons, HTTP webhooks, and schedulers
// run without any identity, so they must only ever call internal functions.
import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const actionModules = import.meta.glob("./actions/*.ts", { eager: true }) as Record<
  string,
  Record<string, { isInternal?: boolean }>
>;
const rawSources = import.meta.glob("./actions/*.ts", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;
const httpSource = import.meta.glob("./http.ts", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

describe("automation callers never reach auth-guarded publics", () => {
  test("no action calls api.queries / api.mutations", () => {
    const offenders: string[] = [];
    for (const [path, src] of Object.entries(rawSources)) {
      if (/ctx\.run(Query|Mutation)\(\s*api\.(queries|mutations)\./.test(src)) {
        offenders.push(path);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("http.ts uses internal.users.updateCompanySubscription (internalMutation)", () => {
    const src = Object.values(httpSource)[0] ?? "";
    expect(src).toContain("internal.users.updateCompanySubscription");
    expect(src).not.toContain("api.users.updateCompanySubscription");
  });

  test("cron target actions are registered internal (not just referenced)", () => {
    const byName = (fn: string) =>
      Object.entries(actionModules).find(([p]) => p.endsWith(`/${fn}.ts`))?.[1];
    const reminders = byName("sendDeadlineReminders")?.sendDeadlineReminders;
    const sweep = byName("autopilot")?.runAutopilotSweep;
    const parse = byName("parseResumeEmail")?.parseResumeEmail;
    // registration flags, not anyApi references: these fail if a target is
    // removed or flipped back to a public action
    expect(reminders?.isInternal).toBe(true);
    expect(sweep?.isInternal).toBe(true);
    expect(parse?.isInternal).toBe(true);
  });

  test("frontend-facing actions stay public but require sign-in", () => {
    const joan = Object.entries(actionModules).find(([p]) => p.endsWith("/joanChat.ts"))?.[1];
    expect(joan?.chat?.isInternal).toBeFalsy(); // still the frontend entry point
    const src = Object.entries(rawSources).find(([p]) => p.endsWith("/joanChat.ts"))?.[1] ?? "";
    expect(src).toContain("await requireAuth(ctx);");
  });
});

describe("internal twins work without identity; wrappers still require auth", () => {
  test("getCandidatesByCompany: internal answers, public rejects", async () => {
    const t = convexTest(schema, modules);
    const rows = await t.query(internal.queries.internalGetCandidatesByCompany, {
      companyId: "company-none",
    });
    expect(rows).toEqual([]);
    await expect(
      t.query(api.queries.getCandidatesByCompany, { companyId: "company-none" }),
    ).rejects.toThrow(/Unauthenticated/);
  });

  test("logJoanActivity: internal inserts without identity", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(internal.mutations.internalLogJoanActivity, {
      companyId: "company-a",
      action: "sent_reminder",
      description: "automation test",
      success: true,
    });
    const rows = await t.run((ctx) => ctx.db.query("joan_activity").collect());
    expect(rows).toHaveLength(1);
    expect(rows[0].companyId).toBe("company-a");
    await expect(
      t.mutation(api.mutations.logJoanActivity, {
        companyId: "company-a",
        action: "sent_reminder",
        description: "x",
        success: true,
      }),
    ).rejects.toThrow(/Unauthenticated/);
  });
});
