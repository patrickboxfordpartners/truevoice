import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { api, internal, components } from "./_generated/api";
import { registerStaticRoutes } from "@convex-dev/static-hosting";
import { getAuthUserId } from "@convex-dev/auth/server";
import { ASSEMBLYAI_TOKEN_LIMIT, ASSEMBLYAI_WINDOW_MS } from "./lib/tokenWindow";

const http = httpRouter();

/**
 * AgentMail Webhook Endpoint
 *
 * Receives incoming emails from AgentMail and routes them to candidates
 * Joan analyzes each email and decides where it belongs in the hiring pipeline
 */
http.route({
  path: "/agentmail/webhook",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      // Verify AgentMail webhook signature
      const signature = request.headers.get("x-agentmail-signature");
      const timestamp = request.headers.get("x-agentmail-timestamp");
      const webhookSecret = process.env.AGENTMAIL_WEBHOOK_SECRET;

      if (!signature || !timestamp) {
        return new Response(JSON.stringify({ error: "Missing signature" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (!webhookSecret) {
        console.error("AGENTMAIL_WEBHOOK_SECRET not configured");
        return new Response(JSON.stringify({ error: "Webhook not configured" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }

      // Reject stale timestamps (5 minute window)
      const timestampAge = Math.abs(Date.now() - Number(timestamp));
      if (isNaN(timestampAge) || timestampAge > 300_000) {
        return new Response(JSON.stringify({ error: "Stale timestamp" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }

      // Verify HMAC signature
      const rawBody = await request.text();
      const encoder = new TextEncoder();
      const key = await crypto.subtle.importKey(
        "raw",
        encoder.encode(webhookSecret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
      );
      const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${rawBody}`));
      const expectedSignature = Array.from(new Uint8Array(mac))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");

      if (signature !== expectedSignature) {
        return new Response(JSON.stringify({ error: "Invalid signature" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        });
      }

      // Parse webhook payload (from rawBody since stream was consumed for signature check)
      const payload = JSON.parse(rawBody);

      const {
        messageId,
        threadId,
        from,
        to,
        subject,
        body,
        bodyHtml,
        inReplyTo,
        receivedAt,
        attachments,
      } = payload;

      // Check if this is a resume forwarding email (jobs@, hiring@, careers@)
      const isResumeForwarding = /^(jobs|hiring|careers|resumes)@/i.test(to || "");

      if (isResumeForwarding) {
        // Handle resume forwarding
        const parseResult = await ctx.runAction(internal.actions.parseResumeEmail.parseResumeEmail, {
          emailFrom: from,
          emailSubject: subject,
          emailBody: body,
          attachments: attachments || [],
        });

        if (parseResult.success && parseResult.candidateCreated) {
          return new Response(
            JSON.stringify({
              success: true,
              message: `Candidate ${parseResult.candidateName} created from resume`,
              candidateId: parseResult.candidateId,
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }
          );
        } else {
          return new Response(
            JSON.stringify({
              success: false,
              error: parseResult.error || "Failed to parse resume",
            }),
            {
              status: 400,
              headers: { "Content-Type": "application/json" },
            }
          );
        }
      }

      // Match email to candidate using Joan's routing logic
      const routing = await routeEmailToCandidate(ctx, from, subject, body);

      if (!routing.candidateId) {
        console.warn("Joan could not route email to candidate:", {
          from,
          subject,
          reason: routing.reason,
        });
      }

      // Store email thread
      await ctx.runMutation(internal.mutations.internalCreateEmailThread, {
        candidateId: routing.candidateId,
        companyId: routing.companyId,
        from,
        to,
        subject,
        body,
        bodyHtml,
        threadId,
        messageId,
        inReplyTo,
        routingConfidence: routing.confidence,
        routingReason: routing.reason,
        emailType: routing.emailType,
        requiresAction: routing.requiresAction,
        suggestedActionItem: routing.suggestedActionItem,
      });

      // Log Joan's activity
      await ctx.runMutation(internal.mutations.internalLogJoanActivity, {
        companyId: routing.companyId,
        candidateId: routing.candidateId,
        action: "routed_email",
        description: routing.candidateId
          ? `Joan routed email from ${from} to candidate pipeline`
          : `Joan received email from ${from} but could not match to a candidate`,
        details: {
          from,
          subject,
          confidence: routing.confidence,
          emailType: routing.emailType,
        },
        success: !!routing.candidateId,
      });

      return new Response(JSON.stringify({ success: true, routed: !!routing.candidateId }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (error) {
      console.error("AgentMail webhook error:", error);
      return new Response(
        JSON.stringify({
          error: error instanceof Error ? error.message : "Unknown error",
        }),
        {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }
      );
    }
  }),
});

/**
 * Joan's email routing logic
 * Matches incoming emails to candidates in the hiring pipeline
 */
async function routeEmailToCandidate(
  ctx: any,
  from: string,
  subject: string,
  body: string
): Promise<{
  candidateId?: string;
  companyId: string;
  confidence: number;
  reason: string;
  emailType?: "scheduling" | "follow_up" | "reference" | "offer" | "rejection" | "question" | "other";
  requiresAction: boolean;
  suggestedActionItem?: string;
}> {
  // Resolve company from env or reject -- hardcoded default breaks multi-tenancy
  const companyId = process.env.DEFAULT_COMPANY_ID;
  if (!companyId) {
    return {
      companyId: "unknown",
      confidence: 0,
      reason: "DEFAULT_COMPANY_ID not configured",
      requiresAction: false,
    };
  }

  // Strategy 1: Direct email match
  // Look for candidate with matching email address
  const allCandidates = await ctx.runQuery(internal.queries.internalGetCandidatesByCompany, {
    companyId,
  });

  for (const candidate of allCandidates) {
    if (from.toLowerCase().includes(candidate.candidateEmail.toLowerCase())) {
      return {
        candidateId: candidate._id,
        companyId,
        confidence: 1.0,
        reason: `Email from ${from} matches candidate ${candidate.candidateEmail}`,
        emailType: classifyEmailType(subject, body),
        requiresAction: detectActionRequired(subject, body),
        suggestedActionItem: suggestActionItem(subject, body),
      };
    }
  }

  // Strategy 2: Subject line contains candidate name
  for (const candidate of allCandidates) {
    const nameWords = candidate.candidateName.toLowerCase().split(" ");
    const subjectLower = subject.toLowerCase();

    if (nameWords.every((word) => subjectLower.includes(word))) {
      return {
        candidateId: candidate._id,
        companyId,
        confidence: 0.85,
        reason: `Subject "${subject}" mentions candidate ${candidate.candidateName}`,
        emailType: classifyEmailType(subject, body),
        requiresAction: detectActionRequired(subject, body),
        suggestedActionItem: suggestActionItem(subject, body),
      };
    }
  }

  // Strategy 3: Body contains candidate email or name
  const bodyLower = body.toLowerCase();
  for (const candidate of allCandidates) {
    if (
      bodyLower.includes(candidate.candidateEmail.toLowerCase()) ||
      bodyLower.includes(candidate.candidateName.toLowerCase())
    ) {
      return {
        candidateId: candidate._id,
        companyId,
        confidence: 0.7,
        reason: `Email body mentions candidate ${candidate.candidateName}`,
        emailType: classifyEmailType(subject, body),
        requiresAction: detectActionRequired(subject, body),
        suggestedActionItem: suggestActionItem(subject, body),
      };
    }
  }

  // No match found
  return {
    companyId,
    confidence: 0,
    reason: "Could not match email to any candidate in pipeline",
    emailType: classifyEmailType(subject, body),
    requiresAction: false,
  };
}

/**
 * Classify email type based on content
 */
function classifyEmailType(
  subject: string,
  body: string
): "scheduling" | "follow_up" | "reference" | "offer" | "rejection" | "question" | "other" {
  const combined = `${subject} ${body}`.toLowerCase();

  if (/schedule|calendar|meeting|interview|time|availability/i.test(combined)) {
    return "scheduling";
  }
  if (/reference|recommendation|check|former|previous employer/i.test(combined)) {
    return "reference";
  }
  if (/offer|compensation|salary|start date|onboarding/i.test(combined)) {
    return "offer";
  }
  if (/unfortunately|regret|not moving forward|decided to|other candidates/i.test(combined)) {
    return "rejection";
  }
  if (/\?|question|clarif|wondering|could you|can you/i.test(combined)) {
    return "question";
  }
  if (/following up|checking in|wanted to reach|status|update/i.test(combined)) {
    return "follow_up";
  }

  return "other";
}

/**
 * Detect if email requires action
 */
function detectActionRequired(subject: string, body: string): boolean {
  const combined = `${subject} ${body}`.toLowerCase();

  // Emails that typically need a response
  return /\?|please respond|need|require|urgent|deadline|by when|asap/i.test(combined);
}

/**
 * Suggest action item text based on email content
 */
function suggestActionItem(subject: string, body: string): string | undefined {
  const emailType = classifyEmailType(subject, body);

  switch (emailType) {
    case "scheduling":
      return "Schedule interview time with candidate";
    case "reference":
      return "Complete reference check";
    case "offer":
      return "Prepare and send offer letter";
    case "question":
      return "Respond to candidate question";
    case "follow_up":
      return "Follow up on interview status";
    default:
      return undefined;
  }
}

/**
 * ATS Webhook Endpoint
 *
 * Receives candidate data from external ATS systems (Greenhouse, Lever, etc.)
 * and creates pipeline entries for Joan to process.
 *
 * Expected payload:
 * {
 *   candidateName: string,
 *   candidateEmail: string,
 *   position: string,
 *   companyId: string,
 *   source?: string,          // "greenhouse", "lever", etc.
 *   linkedinUrl?: string,
 *   githubUrl?: string,
 *   resumeText?: string,
 *   resumeUrl?: string,
 *   externalId?: string        // ATS-side candidate ID
 * }
 */
http.route({
  path: "/ats/webhook",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const authHeader = request.headers.get("authorization");
      if (!authHeader?.startsWith("Bearer ")) {
        return new Response(
          JSON.stringify({ error: "Missing or invalid Authorization header" }),
          { status: 401, headers: { "Content-Type": "application/json" } }
        );
      }

      const atsWebhookSecret = process.env.ATS_WEBHOOK_SECRET;
      if (!atsWebhookSecret) {
        console.error("ATS_WEBHOOK_SECRET not configured");
        return new Response(
          JSON.stringify({ error: "Webhook not configured" }),
          { status: 500, headers: { "Content-Type": "application/json" } }
        );
      }

      const token = authHeader.slice(7);
      if (token !== atsWebhookSecret) {
        return new Response(
          JSON.stringify({ error: "Invalid token" }),
          { status: 403, headers: { "Content-Type": "application/json" } }
        );
      }

      const payload = await request.json();

      const { candidateName, candidateEmail, position, companyId } = payload;
      if (!candidateName || !candidateEmail || !position || !companyId) {
        return new Response(
          JSON.stringify({ error: "Missing required fields: candidateName, candidateEmail, position, companyId" }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      const interviewId = payload.externalId || `ats-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

      const candidateId = await ctx.runMutation(internal.mutations.internalCreateCandidate, {
        interviewId,
        candidateName,
        candidateEmail,
        position,
        companyId,
        stage: "screening",
        movedBy: "joan",
        linkedinUrl: payload.linkedinUrl,
        githubUrl: payload.githubUrl,
        resumeText: payload.resumeText,
        resumeUrl: payload.resumeUrl,
      });

      await ctx.runMutation(internal.mutations.internalLogJoanActivity, {
        companyId,
        candidateId,
        action: "created_from_email",
        description: `Joan imported ${candidateName} from ${payload.source || "ATS"} webhook for ${position}`,
        details: {
          source: payload.source,
          externalId: payload.externalId,
        },
        success: true,
      });

      return new Response(
        JSON.stringify({ success: true, candidateId, interviewId }),
        { status: 201, headers: { "Content-Type": "application/json" } }
      );
    } catch (error) {
      console.error("ATS webhook error:", error);
      return new Response(
        JSON.stringify({ error: error instanceof Error ? error.message : "Unknown error" }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }),
});

const assemblyAiCors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Content-Type": "application/json",
};

function assemblyAiJson(body: unknown, status: number) {
  return new Response(JSON.stringify(body), { status, headers: assemblyAiCors });
}

/**
 * Short-lived AssemblyAI streaming token.
 * The interview room calls this before opening the websocket. The interview
 * must exist and still be scheduled or in progress. A candidate token, when
 * sent, has to match the interview.
 */
http.route({
  path: "/assemblyai/token",
  method: "OPTIONS",
  handler: httpAction(async () => {
    return new Response(null, { status: 204, headers: assemblyAiCors });
  }),
});

http.route({
  path: "/assemblyai/token",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return assemblyAiJson({ error: "Invalid JSON body" }, 400);
    }

    const interviewId =
      body && typeof body === "object" && "interview_id" in body
        ? (body as { interview_id?: unknown }).interview_id
        : undefined;
    const candidateToken =
      body && typeof body === "object" && "candidate_token" in body
        ? (body as { candidate_token?: unknown }).candidate_token
        : undefined;

    if (typeof interviewId !== "string" || interviewId.length === 0) {
      return assemblyAiJson({ error: "Missing required field: interview_id" }, 400);
    }
    if (candidateToken !== undefined && typeof candidateToken !== "string") {
      return assemblyAiJson({ error: "Invalid candidate_token" }, 400);
    }

    const interview = await ctx.runQuery(internal.interviews.getForTranscription, {
      interviewId,
    });
    if (!interview) {
      return assemblyAiJson({ error: "Interview not found" }, 404);
    }
    if (interview.status !== "scheduled" && interview.status !== "in_progress") {
      return assemblyAiJson({ error: "Interview is not active" }, 403);
    }
    // Callers must prove access: either the candidate's invite token, or a
    // signed-in member of the company that owns the interview (same rule as
    // the LiveKit and Deepgram token actions).
    if (candidateToken) {
      if (candidateToken !== interview.candidateToken) {
        return assemblyAiJson({ error: "Unauthorized" }, 401);
      }
    } else {
      const userId = await getAuthUserId(ctx);
      if (!userId) {
        return assemblyAiJson({ error: "Unauthorized" }, 401);
      }
      const access = await ctx.runQuery(internal.interviews.getForMediaAccess, {
        interviewId,
      });
      const companyId = await ctx.runQuery(internal.interviews.getCompanyIdForUser, {
        userId,
      });
      if (!access || !companyId || companyId !== access.companyId) {
        return assemblyAiJson({ error: "Unauthorized" }, 401);
      }
    }

    const slot = await ctx.runMutation(internal.mediaTokens.consume, {
      bucket: `assemblyai:${interviewId}`,
      windowMs: ASSEMBLYAI_WINDOW_MS,
      limit: ASSEMBLYAI_TOKEN_LIMIT,
    });
    if (!slot.allowed) {
      return assemblyAiJson({ error: "Too many token requests. Try again shortly." }, 429);
    }

    const assemblyaiKey = process.env.ASSEMBLYAI_API_KEY;
    if (!assemblyaiKey) {
      return assemblyAiJson({ error: "AssemblyAI not configured" }, 500);
    }

    const tokenResponse = await fetch(
      "https://streaming.assemblyai.com/v3/token?expires_in_seconds=60",
      { headers: { authorization: assemblyaiKey } }
    );
    if (!tokenResponse.ok) {
      console.error("[assemblyai-token] Error status:", tokenResponse.status);
      return assemblyAiJson({ error: "Failed to generate AssemblyAI token" }, 502);
    }

    const tokenData = await tokenResponse.json();
    if (!tokenData || typeof tokenData.token !== "string") {
      return assemblyAiJson({ error: "Failed to generate AssemblyAI token" }, 502);
    }

    return assemblyAiJson(
      { token: tokenData.token, expires_in_seconds: 60 },
      200
    );
  }),
});

/**
 * Stripe Webhook
 */
http.route({
  path: "/stripe/webhook",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const stripeKey = process.env.STRIPE_SECRET_KEY;
      const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
      if (!stripeKey || !webhookSecret) {
        return new Response(JSON.stringify({ error: "Stripe not configured" }), { status: 500 });
      }

      const Stripe = (await import("stripe")).default;
      const stripe = new Stripe(stripeKey);

      const body = await request.text();
      const signature = request.headers.get("stripe-signature");
      if (!signature) {
        return new Response(JSON.stringify({ error: "Missing stripe-signature" }), { status: 400 });
      }

      const event = await stripe.webhooks.constructEventAsync(body, signature, webhookSecret);

      const PRICE_TO_TIER: Record<string, string> = {
        [process.env.STRIPE_PRICE_STARTER_MONTHLY || ""]: "starter",
        [process.env.STRIPE_PRICE_STARTER_YEARLY || ""]: "starter",
        [process.env.STRIPE_PRICE_PRO_MONTHLY || ""]: "pro",
        [process.env.STRIPE_PRICE_PRO_YEARLY || ""]: "pro",
        [process.env.STRIPE_PRICE_SCALE_MONTHLY || ""]: "scale",
        [process.env.STRIPE_PRICE_SCALE_YEARLY || ""]: "scale",
      };

      if (event.type === "checkout.session.completed") {
        const session = event.data.object as any;
        if (session.mode !== "subscription" || !session.subscription) break_out: { break break_out; }
        else {
          const subscription = await stripe.subscriptions.retrieve(session.subscription as string);
          const companyId = subscription.metadata?.convex_company_id;
          if (!companyId) { console.error("[stripe-webhook] No convex_company_id in metadata"); }
          else {
            const priceId = subscription.items.data[0]?.price?.id || "";
            const tier = PRICE_TO_TIER[priceId] || "starter";
            await ctx.runMutation(internal.users.updateCompanySubscription, {
              companyId, subscriptionTier: tier, stripeCustomerId: session.customer,
            });
          }
        }
      } else if (event.type === "customer.subscription.updated") {
        const subscription = event.data.object as any;
        const companyId = subscription.metadata?.convex_company_id;
        if (companyId) {
          const priceId = subscription.items.data[0]?.price?.id || "";
          const tier = PRICE_TO_TIER[priceId] || "starter";
          await ctx.runMutation(internal.users.updateCompanySubscription, {
            companyId, subscriptionTier: tier,
          });
        }
      } else if (event.type === "customer.subscription.deleted") {
        const subscription = event.data.object as any;
        const companyId = subscription.metadata?.convex_company_id;
        if (companyId) {
          await ctx.runMutation(internal.users.updateCompanySubscription, {
            companyId, subscriptionTier: "free",
          });
        }
      }

      return new Response(JSON.stringify({ received: true }), {
        headers: { "Content-Type": "application/json" },
      });
    } catch (err) {
      console.error("[stripe-webhook] Error:", err);
      return new Response(JSON.stringify({ error: (err as Error).message }), {
        status: 400, headers: { "Content-Type": "application/json" },
      });
    }
  }),
});

// Auth routes (sign-in, sign-out, OIDC discovery)
import { auth } from "./auth";
auth.addHttpRoutes(http);

// Register static hosting routes (serves built React app)
registerStaticRoutes(http, components.staticHosting);

export default http;
