
const { runDbTransaction } = require("../services/db-transaction-service");
const express = require("express");
const bcrypt = require("bcryptjs");
const crypto = require("node:crypto");
const { z } = require("zod");

const prisma = require("../prisma");
const { runRootCommit, classifyCommitConflict } = require("../services/db-commit-kernel");
const { authRequired } = require("../middleware/auth");
const { sha256 } = require("../utils/crypto");
const {
  publicUser,
  issueEmailVerification,
  enqueueInitialEmailVerification,
  issuePasswordReset,
  issueLoginTokens,
  verifyEmailByToken,
  verifyEmailByCode,
  refreshAccessToken,
  revokeRefreshToken,
} = require("../services/auth-service");
const { resolveEffectivePermissions, validateAssignedCreators } = require("../services/team-access-control");
const { cleanFunctions, ensureRoleExists, lockTeamRoleLifecycle, materializeInvitationMemberWithinTransaction } = require("../services/team-administration-service");
const { audit } = require("../services/audit-service");
const { publishDesktopControlEvent } = require("../services/desktop-control-events");
const { lockTeamControlPlaneTopology, lockLiveTeamControlPlaneCreators } = require("../services/team-control-plane-authority-service");
const { assertTeamControlPlaneWriteAdmission } = require("../services/database-write-contract-service");
const { acquireAuthorizationUserLock, assertCurrentAuthorizationSession } = require("../services/authorization-session-authority-service");
const { dbAuthorityNow } = require("../services/db-time-authority-service");
const { newPasswordSchema } = require("../services/account-password-policy");
const { principalDeviceContext } = require("../services/principal-device-context-service");
const { acceptInvitationForUser, invitationAgencyForAccount } = require("../services/invitation-acceptance-service");

const webTransport = require("../services/website-session-transport");
const { requireAuthMail } = require("../services/website-config-service");
function createAuthRouter({ web = false } = {}) {
const router = express.Router();
if (web) router.use(webTransport.prepareAuthRequest);

async function prepareSessionResponse({ db, user, membership, deviceId }) {
  return {
    permissions: await resolveEffectivePermissions({ member: membership, db }),
    ...(!web && deviceId ? {
      principalDevice: await principalDeviceContext({ db, userId: user.id, agencyId: membership.agencyId, deviceId }),
    } : {}),
  };
}

const registerSchema = z.object({
  email: z.string().email(),
  password: newPasswordSchema,
  name: z.string().min(1).max(80).optional(),
  agencyName: z.string().min(1).max(120).optional(),
  inviteToken: z.string().min(10).optional().nullable(),
});

const loginSchema = z.object({
  expectedUserId: z.string().min(1).max(180).optional(),
  agencyId: z.string().min(1).max(180).optional(),
  inviteToken: z.string().min(10).max(512).optional(),
  email: z.string().email(),
  password: z.string().min(1),
  rememberDevice: z.boolean().optional(),
  deviceId: z.string().max(160).optional().nullable(),
  client: z.string().max(80).optional().nullable(),
  authorizationScopeIncarnation: z.string().min(8).max(220).optional().nullable(),
});

const verifyCodeSchema = z.object({
  email: z.string().email(),
  code: z.string().min(4).max(12),
});

const emailOnlySchema = z.object({
  email: z.string().email(),
});

const refreshSchema = z.object({
  refreshToken: z.string().min(20),
  deviceId: z.string().max(160).optional().nullable(),
  client: z.string().max(80).optional().nullable(),
  authorizationScopeIncarnation: z.string().min(8).max(220).optional().nullable(),
});

const resetPasswordSchema = z.object({
  token: z.string().min(20).max(256),
  password: newPasswordSchema,
});


function hashInviteToken(value) {
  return crypto.createHash("sha256").update(String(value || "")).digest("hex");
}

function roleKeyToLegacy(roleKey) {
  const k = String(roleKey || "").toLowerCase();
  if (k === "owner") return "OWNER";
  if (k === "manager") return "MANAGER";
  if (k === "supervisor") return "MANAGER";
  if (k === "analyst") return "OPERATOR";
  if (k === "chatter") return "OPERATOR";
  if (k === "sexter") return "OPERATOR";
  return "OPERATOR";
}

function initialsFrom(value) {
  return String(value || "??").trim().slice(0, 2).toUpperCase();
}

async function loadValidInvitation(token, tx = prisma) {
  const rawToken = String(token || "").trim();
  if (!rawToken) return null;

  const inv = await tx.agencyInvitation.findUnique({
    where: { tokenHash: hashInviteToken(rawToken) },
    include: { agency: true },
  });

  if (!inv) {
    return { ok: false, status: 404, code: "INVITE_NOT_FOUND", error: "Invitation not found" };
  }

  if (inv.revokedAt) {
    return { ok: false, status: 409, code: "INVITE_REVOKED", error: "Invitation was revoked" };
  }

  if (inv.claimedAt) {
    return { ok: false, status: 409, code: "INVITE_CLAIMED", error: "Invitation already claimed" };
  }

  if (inv.expiresAt < new Date()) {
    return { ok: false, status: 410, code: "INVITE_EXPIRED", error: "Invitation expired" };
  }

  if (inv.agency?.deletedAt) {
    return { ok: false, status: 409, code: "AGENCY_DELETED", error: "Agency was deleted" };
  }

  return { ok: true, invitation: inv };
}


function validationError(res, err) {
  return res.status(400).json({
    ok: false,
    code: "VALIDATION_ERROR",
    error: err.issues?.[0]?.message || "Validation error",
    issues: err.issues || [],
  });
}

router.post("/register", async (req, res) => {
  try {
    if (web && !requireAuthMail(res)) return;
    const input = registerSchema.parse(req.body);
    const email = input.email.toLowerCase().trim();
    const inviteToken = String(input.inviteToken || "").trim();

    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      return res.status(409).json({
        ok: false,
        code: "EMAIL_TAKEN",
        error: inviteToken
          ? "Email is already registered. Sign in first, then accept the invitation."
          : "Email is already registered",
        inviteLoginRequired: !!inviteToken,
      });
    }

    let invitationCheck = null;
    if (inviteToken) {
      invitationCheck = await loadValidInvitation(inviteToken);
      if (!invitationCheck?.ok) {
        return res.status(invitationCheck.status || 400).json(invitationCheck);
      }

      if (invitationCheck.invitation.email) {
        const inviteEmail = String(invitationCheck.invitation.email).toLowerCase().trim();
        if (inviteEmail !== email) {
          return res.status(403).json({
            ok: false,
            code: "EMAIL_MISMATCH",
            error: "This invitation was sent to a different email address",
          });
        }
      }
    }

    const passwordHash = await bcrypt.hash(input.password, 12);

    const result = await runRootCommit(prisma, async ({ tx }) => {
      const user = await tx.user.create({
        data: {
          email,
          passwordHash,
          name: input.name || null,
        },
      });

      if (inviteToken) {
        const checked = await loadValidInvitation(inviteToken, tx);
        if (!checked?.ok) {
          const err = new Error(checked?.error || "Invitation is no longer valid");
          err.status = checked?.status || 400;
          err.code = checked?.code || "INVITE_INVALID";
          throw err;
        }

        const inv = checked.invitation;
        let roleKey;
        try {
          // Registration-time invitation claim is also a durable role
          // assignment. Keep custom-role deletion behind the same shared
          // lifecycle fence until the new member and claimed invite commit.
          await lockTeamControlPlaneTopology({ tx, agencyId: inv.agencyId });
          await lockTeamRoleLifecycle({ tx, agencyId: inv.agencyId, roleKey: inv.roleKey, mode: "share", agencyAlreadyLocked: true });
          roleKey = await ensureRoleExists({ agencyId: inv.agencyId, roleKey: inv.roleKey, db: tx });
        } catch (lockError) {
          if (classifyCommitConflict(lockError)) throw lockError;
          if (String(lockError?.code || "").startsWith("TEAM_CONTROL_PLANE_")) throw lockError;
          const err = new Error("Invitation role is no longer available");
          err.status = 409;
          err.code = "INVITE_ROLE_STALE";
          throw err;
        }
        if (roleKey === "owner") {
          const err = new Error("Owner membership cannot be granted by invitation");
          err.status = 409;
          err.code = "INVITE_OWNER_FORBIDDEN";
          throw err;
        }

        const creatorScope = await validateAssignedCreators({
          agencyId: inv.agencyId,
          assignedCreators: inv.assignedCreators ?? [],
          db: tx,
        });
        if (!creatorScope.ok) {
          const err = new Error("Invitation contains creators that are no longer available");
          err.status = 409;
          err.code = "INVITE_CREATOR_SCOPE_STALE";
          err.details = { unknownCreatorIds: creatorScope.unknownCreatorIds };
          throw err;
        }
        const creatorLocks = await lockLiveTeamControlPlaneCreators({
          tx,
          agencyId: inv.agencyId,
          creatorIds: creatorScope.normalized?.mode === "scoped" ? creatorScope.normalized.creatorIds : [],
          mode: "share",
        });
        if (creatorLocks.missingCreatorIds.length) {
          const err = new Error("Invitation contains creators that are no longer available");
          err.status = 409;
          err.code = "INVITE_CREATOR_SCOPE_STALE";
          err.details = { unknownCreatorIds: creatorLocks.missingCreatorIds };
          throw err;
        }
        const functions = cleanFunctions(inv.functions);
        const membership = await materializeInvitationMemberWithinTransaction({
          tx,
          agencyId: inv.agencyId,
          userId: user.id,
          roleKey,
          displayName: inv.displayName || input.name || null,
          initials: initialsFrom(inv.displayName || input.name || email),
          commission: inv.commission || { kind: "none" },
          assignedCreators: creatorScope.value,
          permissions: {},
        });
        const member = membership.member;
        if (functions.length) {
          await tx.teamMemberFunction.createMany({
            data: functions.map((functionKey) => ({ agencyId: inv.agencyId, memberId: member.id, functionKey })),
            skipDuplicates: true,
          });
        }

        const now = await dbAuthorityNow({ db: tx });
        const claimed = await tx.agencyInvitation.updateMany({
          where: {
            id: inv.id,
            tokenHash: hashInviteToken(inviteToken),
            claimedAt: null,
            revokedAt: null,
            expiresAt: { gt: now },
          },
          data: {
            claimedAt: now,
            claimedByUserId: user.id,
            claimedMemberId: member.id,
          },
        });
        if (claimed.count !== 1) {
          const err = new Error("Invitation changed while registration was in progress");
          err.status = 409;
          err.code = "INVITE_CHANGED";
          throw err;
        }

        await audit({
          agencyId: inv.agencyId,
          actorUserId: user.id,
          action: "team.invitation.claimed",
          targetType: "agency_member",
          targetId: member.id,
          metadata: { invitationId: inv.id, roleKey, functions, registrationFlow: true },
          db: tx,
          required: true,
        });

        return {
          user,
          agency: inv.agency,
          member,
          verificationMailId: await enqueueInitialEmailVerification(tx, user),
          invitationClaimed: true,
          inviteRoleKey: roleKey,
        };
      }

      // New Agency + OWNER bootstrap creates Team current authority. During an
      // incompatible rolling release it must not become a new authority surface
      // until the old binary has been drained and TEAM_CONTROL_PLANE is ACTIVE.
      await assertTeamControlPlaneWriteAdmission(tx);
      // phase4_issue_agency_trial issues the current global duration under the
      // policy row lock using DB time; invitations never create another trial.
      const agency = await tx.agency.create({
        data: {
          name: input.agencyName || "NOD Agency",
        },
      });

      const member = await tx.agencyMember.create({
        data: {
          userId: user.id,
          agencyId: agency.id,
          role: "OWNER",
          roleKey: "owner",
          displayName: input.name || null,
          assignedCreators: "all",
          permissions: {},
        },
      });

      // Audit15 projection authority starts with the agency. Zero Response/Dialog
      // rows after this timestamp are an authoritative zero, not a signal to
      // fall back to legacy telemetry heuristics.
      const projectionCoverageFrom = new Date();
      await tx.teamProjectionCoverage.create({
        data: {
          agencyId: agency.id,
          responseCoverageFrom: projectionCoverageFrom,
          dialogCoverageFrom: projectionCoverageFrom,
          source: "agency_created_after_audit15",
        },
      });
      await tx.teamHistoricalAnalyticsCoverage.create({
        data: {
          agencyId: agency.id,
          activityCoverageFrom: projectionCoverageFrom,
          moneyCoverageFrom: projectionCoverageFrom,
          source: "agency_created_after_phase2_history",
          backfilledAt: projectionCoverageFrom,
        },
      });

      return { user, agency, member, verificationMailId: await enqueueInitialEmailVerification(tx, user), invitationClaimed: false };
    }, { profile: "TEAM_MANAGEMENT", authority: { kind: "REGISTRATION", agencyId: invitationCheck?.invitation?.agencyId || null }, conflictCode: "REGISTRATION_CONCURRENT_CHANGE" });

    if (result.invitationClaimed === true) {
      try {
        publishDesktopControlEvent({
          type: "ACCESS_EPOCH_CHANGED",
          agencyId: result.agency.id,
          accessEpoch: Number(result.member.accessEpoch || 1),
          targetUserId: result.user.id,
          targetMemberId: result.member.id,
          requestId: req.headers?.["x-request-id"] || null,
        });
      } catch (eventError) {
        console.error("[auth/register/control-access-epoch] failed:", eventError);
      }
    }
    // User, membership and verification outbox commit together. A provider
    // outage after that commit must not turn a created account into HTTP 500.
    let emailResult;
    try {
      const mail = require("../services/auth-mail-outbox-service");
      emailResult = await (web ? mail.deliverAuthMailForRequest : mail.deliverAuthMail)({ db: prisma, id: result.verificationMailId });
    }
    catch (_) { emailResult = { ok: false, code: "AUTH_MAIL_PENDING" }; }
    const verification = { emailResult };

    return res.status(201).json({
      ok: true,
      emailVerificationRequired: true,
      emailSent: verification.emailResult?.ok === true && !verification.emailResult?.skipped,
      user: publicUser(result.user),
      ...(!web && input.deviceId ? { principalDevice: await principalDeviceContext({ db: prisma, userId: result.user.id, agencyId: result.membership.agencyId, deviceId: input.deviceId }) } : {}),
      agency: result.agency,
      role: result.member.role,
      roleKey: result.member.roleKey || result.inviteRoleKey || null,
      invitationClaimed: result.invitationClaimed === true,
    });
  } catch (err) {
    if (err?.issues) return validationError(res, err);
    if (err?.code === "P2002" && Array.isArray(err.meta?.target) && err.meta.target.includes("email")) {
      return res.status(409).json({ ok: false, code: "EMAIL_TAKEN", error: "Email is already registered" });
    }
    if (err?.code === "REGISTRATION_CONCURRENT_CHANGE") return res.status(409).json({ ok: false, code: err.code, error: err.message });
    if (err?.code && String(err.code).startsWith("INVITE_")) {
      return res.status(err.status || 400).json({ ok: false, code: err.code, error: err.message });
    }
    if (err?.code && String(err.code).startsWith("TEAM_CONTROL_PLANE_") && Number(err?.status) >= 400 && Number(err?.status) < 600) {
      return res.status(Number(err.status)).json({ ok: false, code: err.code, error: err.message });
    }
    console.error("[auth/register] failed:", err);
    return res.status(500).json({ ok: false, code: "REGISTER_FAILED", error: "Registration failed" });
  }
});

router.get("/verify-email", (req, res) => {
  // Mail scanners may follow GET links. The user confirms on the website;
  // consumption happens only through the existing POST verification authority.
  const token = typeof req.query.token === "string" ? req.query.token : "";
  res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  return res.redirect(303, "/verify-email" + (token.length >= 20 && token.length <= 256 ? "?token=" + encodeURIComponent(token) : ""));
});

router.post("/verify-email", async (req, res) => {
  try {
    const input = z.union([z.object({ token: z.string().min(20).max(256) }).strict(), verifyCodeSchema]).parse(req.body);
    const result = input.token ? await verifyEmailByToken(input.token) : await verifyEmailByCode(input);
    if (!result.ok) return res.status(400).json(result);
    return res.json({ ok: true, user: publicUser(result.user) });
  } catch (err) {
    if (err?.issues) return validationError(res, err);
    console.error("[auth/verify-email POST] failed:", err);
    return res.status(500).json({ ok: false, code: "VERIFY_EMAIL_FAILED", error: "Email verification failed" });
  }
});

router.post("/resend-verification", async (req, res) => {
  try {
    if (web && !requireAuthMail(res)) return;
    const input = emailOnlySchema.parse(req.body);
    const email = input.email.toLowerCase().trim();
    const user = await prisma.user.findUnique({ where: { email } });

    if (!user) return res.json({ ok: true });
    if (user.emailVerifiedAt) return res.json({ ok: true, alreadyVerified: true });

    const verification = await issueEmailVerification(user, { web });
    return res.json({
      ok: true,
      emailSent: verification.emailResult?.ok === true && !verification.emailResult?.skipped,
    });
  } catch (err) {
    if (err?.issues) return validationError(res, err);
    console.error("[auth/resend-verification] failed:", err);
    return res.status(500).json({ ok: false, code: "RESEND_VERIFICATION_FAILED", error: "Failed to resend verification" });
  }
});

async function authenticateAccount(input) {
  const fail = (status, code, message) => { throw Object.assign(new Error(message), { status, code }); };
  const user = await prisma.user.findUnique({ where: { email: input.email.toLowerCase().trim() } });
  if (!user) fail(401, "INVALID_CREDENTIALS", "Invalid email or password");
  if (user.disabledAt) fail(403, "USER_DISABLED", "User is disabled");
  if (!await bcrypt.compare(input.password, user.passwordHash)) fail(401, "INVALID_CREDENTIALS", "Invalid email or password");
  if (!user.emailVerifiedAt) fail(403, "EMAIL_NOT_VERIFIED", "Email is not verified");
  if (input.expectedUserId && input.expectedUserId !== user.id) fail(409, "LOGIN_PRINCIPAL_CHANGED", "The account changed during sign-in");
  return user;
}
async function accountWorkspaceSelection(user, input, { acceptInvite = false } = {}) {
  let selectedAgencyId = input.agencyId || null;
  if (input.inviteToken) {
    const invitedAgency = await invitationAgencyForAccount({ token: input.inviteToken, user });
    if (selectedAgencyId && selectedAgencyId !== invitedAgency.id) throw Object.assign(new Error("The invitation belongs to another agency"), { status: 409, code: "INVITE_AGENCY_MISMATCH" });
    const agency = acceptInvite
      ? (await acceptInvitationForUser({ token: input.inviteToken, userId: user.id, verifiedUser: user, expectedAgencyId: invitedAgency.id, allowClaimedReplay: true })).agency
      : invitedAgency;
    selectedAgencyId = agency.id;
  }
  const memberships = await prisma.agencyMember.findMany({
    where: { userId: user.id, deletedAt: null, deactivatedAt: null, agency: { deletedAt: null } },
    include: { agency: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const workspaces = memberships.map(member => ({ agencyId: member.agencyId, memberId: member.id, name: member.agency.name, role: member.role }));
  const membership = selectedAgencyId ? memberships.find(member => member.agencyId === selectedAgencyId) : memberships.length === 1 ? memberships[0] : null;
  if (selectedAgencyId && !membership && !(input.inviteToken && !acceptInvite)) throw Object.assign(new Error("This agency is not available to your account"), { status: 403, code: "AGENCY_MEMBERSHIP_UNAVAILABLE" });
  return { membership, workspaces, selectedAgencyId: selectedAgencyId || membership?.agencyId || null };
}

// Resolve immutable identity before the client chooses its logical device and
// before a device-bound JWT exists. Credentials are verified again at login;
// expectedUserId prevents an intervening email reassignment from changing it.
router.post("/resolve-principal", require("../middleware/login-admission").loginAdmission({ db: prisma, surface: "member" }), async (req, res) => {
  try {
    const input = loginSchema.pick({ email: true, password: true, deviceId: true, agencyId: true, inviteToken: true }).parse(req.body);
    const user = await authenticateAccount(input);
    const selection = await accountWorkspaceSelection(user, input);
    const legacyDevice = selection.selectedAgencyId
      ? await principalDeviceContext({ db: prisma, userId: user.id, agencyId: selection.selectedAgencyId, deviceId: input.deviceId }) : null;
    return res.json({ ok: true, userId: user.id, legacyDevice, workspaces: selection.workspaces,
      selectedAgencyId: selection.selectedAgencyId, selectionRequired: !selection.selectedAgencyId && selection.workspaces.length > 1 });
  } catch (error) {
    if (error?.issues) return validationError(res, error);
    const status = Number(error?.status) || 500;
    return res.status(status).json({ ok: false, code: error?.code || "LOGIN_PRINCIPAL_RESOLUTION_FAILED",
      error: status < 500 ? error.message : "Could not resolve the account for sign-in" });
  }
});

router.post("/login", require("../middleware/login-admission").loginAdmission({ db: prisma, surface: "member" }), async (req, res) => {
  try {
    const input = loginSchema.parse(req.body);
    const user = await authenticateAccount(input);
    const { membership, workspaces } = await accountWorkspaceSelection(user, input, { acceptInvite: true });
    if (!membership) return res.status(409).json({ ok: false, code: workspaces.length ? "AGENCY_SELECTION_REQUIRED" : "NO_AGENCY",
      error: workspaces.length ? "Choose an agency to sign in" : "Accept an agency invitation to continue", workspaces });
    if (input.expectedUserId && input.expectedUserId !== user.id) {
      return res.status(409).json({ ok: false, code: "LOGIN_PRINCIPAL_CHANGED", error: "The account changed during sign-in. Try signing in again." });
    }

    const tokens = await issueLoginTokens({
      user,
      membership,
      req,
      rememberDevice: input.rememberDevice === true,
      verifyDevicePrincipal: Boolean(input.expectedUserId),
      deviceId: input.deviceId || null,
      client: input.client || null,
      authorizationScopeIncarnation: input.authorizationScopeIncarnation || null,
      prepareResponse: prepareSessionResponse,
    });

    return webTransport.replySession(req, res, {
      ok: true,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      accessTokenExpiresAt: tokens.accessTokenExpiresAt,
      refreshTokenExpiresAt: tokens.refreshTokenExpiresAt,
      authorizationSessionId: tokens.authorizationSessionId || null,
      user: publicUser(tokens.user || user),
      agency: membership.agency,
      activeAgency: membership.agency,
      activeAgencyId: membership.agencyId,
      activeMemberId: membership.id,
      accessEpoch: Number(membership.accessEpoch || 1),
      role: membership.role,
      ...tokens.responseContext,
    }, web);
  } catch (err) {
    if (err?.issues) return validationError(res, err);
    const status = Number(err?.status);
    if (Number.isFinite(status) && status >= 400 && status < 600) {
      return res.status(status).json({ ok: false, code: err.code || "LOGIN_AUTHORIZATION_CHANGED", error: err?.message || "Login authorization changed" });
    }
    console.error("[auth/login] failed:", err);
    return res.status(500).json({ ok: false, code: "LOGIN_FAILED", error: "Login failed" });
  }
});

router.post("/refresh", async (req, res) => {
  try {
    const input = refreshSchema.parse(req.body);
    const result = await refreshAccessToken({
      refreshToken: input.refreshToken,
      req,
      deviceId: input.deviceId || null,
      client: input.client || null,
      authorizationScopeIncarnation: input.authorizationScopeIncarnation || null,
      prepareResponse: prepareSessionResponse,
    });
    if (!result.ok) return res.status(401).json(result);

    return webTransport.replySession(req, res, {
      ok: true,
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      accessTokenExpiresAt: result.accessTokenExpiresAt,
      refreshTokenExpiresAt: result.refreshTokenExpiresAt,
      authorizationSessionId: result.authorizationSessionId || null,
      user: publicUser(result.user),
      agency: result.membership.agency,
      activeAgency: result.membership.agency,
      activeAgencyId: result.membership.agencyId,
      activeMemberId: result.membership.id,
      accessEpoch: Number(result.membership.accessEpoch || 1),
      role: result.membership.role,
      ...result.responseContext,
    }, web);
  } catch (err) {
    if (err?.issues) return validationError(res, err);
    console.error("[auth/refresh] failed:", err);
    return res.status(500).json({ ok: false, code: "REFRESH_FAILED", error: "Failed to refresh session" });
  }
});

router.post("/logout", async (req, res) => {
  try {
    const input = refreshSchema.safeParse(req.body || {});
    if (input.success) await revokeRefreshToken(input.data.refreshToken);
    if (web) webTransport.clearSession(req, res);
    return res.json({ ok: true });
  } catch (err) {
    console.error("[auth/logout] failed:", err);
    return res.status(503).json({ ok: false, code: "LOGOUT_RETRY_REQUIRED", error: "Sign out could not be confirmed. Please try again." });
  }
});

router.post("/forgot-password", async (req, res) => {
  try {
    if (web && !requireAuthMail(res)) return;
    const input = emailOnlySchema.parse(req.body);
    const email = input.email.toLowerCase().trim();
    const user = await prisma.user.findUnique({ where: { email } });

    if (!user) return res.json({ ok: true });

    const reset = await issuePasswordReset(user, { web });
    return res.json({
      ok: true,
      emailSent: reset.emailResult?.ok === true && !reset.emailResult?.skipped,
    });
  } catch (err) {
    if (err?.issues) return validationError(res, err);
    console.error("[auth/forgot-password] failed:", err);
    return res.status(500).json({ ok: false, code: "FORGOT_PASSWORD_FAILED", error: "Failed to start password reset" });
  }
});

router.post("/reset-password", async (req, res) => {
  try {
    const input = resetPasswordSchema.parse(req.body);
    const result = await require("../services/account-password-reset-service").resetAccountPassword({ db: prisma, ...input });
    if (web) webTransport.clearSession(req, res);
    return res.json(result);
  } catch (err) {
    if (err?.issues) return validationError(res, err);
    return res.status(Number(err?.status) || 500).json({ ok: false, code: err?.code || "RESET_PASSWORD_FAILED", error: err?.status ? err.message : "Failed to reset password" });
  }
});

router.get("/me", authRequired, async (req, res) => {
  try {
    const effectivePermissions = await resolveEffectivePermissions({ member: req.auth.membership, db: prisma });
    const state = {
      ok: true,
      user: publicUser(req.auth.user),
      ...(!web && req.auth.deviceId ? { principalDevice: await principalDeviceContext({ db: prisma, userId: req.auth.user.id, agencyId: req.auth.agencyId, deviceId: req.auth.deviceId }) } : {}),
      agency: req.auth.agency,
      activeAgency: req.auth.agency,
      activeAgencyId: req.auth.agencyId,
      activeMemberId: req.auth.memberId,
      accessEpoch: Number(req.auth.membership?.accessEpoch || 1),
      authorizationSessionId: req.auth.authorizationSessionId || null,
      role: req.auth.role,
      permissions: effectivePermissions,
    };
    await assertCurrentAuthorizationSession({ db: prisma, ...req.auth });
    return res.json(state);
  } catch (err) {
    if (err?.code === "SESSION_REVOKED") return res.status(401).json({ ok: false, code: err.code, error: err.message });
    console.error("[auth/me] failed:", err);
    return res.status(500).json({ ok: false, code: "AUTH_ME_FAILED", error: "Failed to load current permissions" });
  }
});

return router;
}
module.exports = createAuthRouter();
module.exports.createAuthRouter = createAuthRouter;
