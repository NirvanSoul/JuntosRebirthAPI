import { afterAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { bootstrapAccount, findCurrentUser, getAccountState, updateProfile } from "../../src/services/account";
import { cancelPendingCoupleSpace, createSpaceWithOwner, listActiveSpaces } from "../../src/services/spaces";
import {
  acceptInvitation,
  createInvitation,
  declineInvitation,
  expireStaleInvitations,
  listInvitations,
  listIncomingInvitations,
  previewInvitation,
  revokeInvitation,
} from "../../src/services/invitations";
import { leaveSpace, listMembers, removeMember, setMemberRole } from "../../src/services/members";
import {
  customExchangeRates,
  importBatches,
  merchantFeedbackAggregates,
  merchantFeedbackVotes,
  session,
  spaceInvitations,
  spaceMembers,
  spaces,
  user,
} from "../../src/db/schema";
import pg from "pg";
import { deleteAccount, deleteAccountData } from "../../src/services/account-lifecycle";
import { cleanupTestUsers, createTestUser, databaseUrlForEngine, registerTestUser, testDb, TEST_USER_PREFIX } from "./harness";

const db = testDb();

afterAll(cleanupTestUsers);

async function person(label: string) {
  const userId = await createTestUser(db, label);
  const currentUser = await findCurrentUser(db, userId);
  await bootstrapAccount(db, currentUser!, "Europe/Madrid");
  const [row] = await db.select({ email: user.email }).from(user).where(eq(user.id, userId));
  return { userId, email: row!.email };
}

async function coupleSpace(ownerId: string) {
  return createSpaceWithOwner(db, ownerId, {
    name: "Juntos",
    type: "couple",
    currency: "EUR",
    timezone: "Europe/Madrid",
  });
}

async function spaceWithPartner(label: string) {
  const owner = await person(`${label}-owner`);
  const partner = await person(`${label}-partner`);
  const space = await coupleSpace(owner.userId);
  const created = await createInvitation(db, {
    spaceId: space.id,
    invitedBy: owner.userId,
    email: partner.email,
    role: "member",
  });
  await acceptInvitation(db, partner.userId, created.token);

  const members = await listMembers(db, space.id);
  const memberIdOf = (userId: string) =>
    members.find((member) => member.userId === userId)!.id;
  return { owner, partner, space, memberIdOf };
}

describe("invitations against PostgreSQL", () => {
  it("sends an invitation to an existing account even when countries differ", async () => {
    const owner = await person("inv-country-owner");
    const partner = await person("inv-country-partner");
    await updateProfile(db, owner.userId, { countryCode: "ES" });
    await updateProfile(db, partner.userId, { countryCode: "VE" });
    const space = await coupleSpace(owner.userId);

    const existing = await createInvitation(db, {
      spaceId: space.id, invitedBy: owner.userId, email: partner.email, role: "member",
    });
    expect(existing.inviteeUserId).toBe(partner.userId);
    expect(await acceptInvitation(db, partner.userId, existing.token)).toBeUndefined();
    expect((await listMembers(db, space.id)).map((member) => member.userId)).not.toContain(partner.userId);
  });

  it("keeps an invitation for a future account despite a later country mismatch", async () => {
    const owner = await person("inv-country-future-owner");
    await updateProfile(db, owner.userId, { countryCode: "ES" });
    const space = await coupleSpace(owner.userId);

    const pending = await createInvitation(db, {
      spaceId: space.id,
      invitedBy: owner.userId,
      email: `itest-country-later-${Date.now()}@integration.test`,
      role: "member",
    });
    const [later] = await db.insert(user).values({
      id: `${TEST_USER_PREFIX}country-later-${Date.now()}`,
      name: "Luego", email: pending.invitation.email, emailVerified: true,
    }).returning({ id: user.id });
    registerTestUser(later!.id);
    const current = await findCurrentUser(db, later!.id);
    await bootstrapAccount(db, current!, "Europe/Madrid");
    await updateProfile(db, later!.id, { countryCode: "VE" });

    expect(await acceptInvitation(db, later!.id, pending.token)).toBeUndefined();
    const [stored] = await db.select({ status: spaceInvitations.status }).from(spaceInvitations).where(eq(spaceInvitations.id, pending.invitation.id));
    expect(stored?.status).toBe("pending");
    expect((await listMembers(db, space.id)).map((member) => member.userId)).not.toContain(later!.id);
  });

  it("leaves the shared space when the profile changes country", async () => {
    const owner = await person("country-change-owner");
    const partner = await person("country-change-partner");
    await updateProfile(db, owner.userId, { countryCode: "ES" });
    await updateProfile(db, partner.userId, { countryCode: "ES" });
    const space = await coupleSpace(owner.userId);
    const invite = await createInvitation(db, { spaceId: space.id, invitedBy: owner.userId, email: partner.email, role: "member" });
    await acceptInvitation(db, partner.userId, invite.token);

    const updated = await updateProfile(db, partner.userId, { countryCode: "VE" });
    expect(updated?.leftSharedSpaceIds).toEqual([space.id]);
    expect((await listMembers(db, space.id)).map((member) => member.userId)).not.toContain(partner.userId);
  });

  it("activates the couple space only when the invitation is accepted", async () => {
    const owner = await person("inv-owner");
    const partner = await person("inv-partner");
    const space = await coupleSpace(owner.userId);
    expect(space.activatedAt).toBeNull();

    const created = await createInvitation(db, {
      spaceId: space.id,
      invitedBy: owner.userId,
      email: partner.email,
      role: "member",
    });
    expect(created.inviteeUserId).toBe(partner.userId);

    // Antes de aceptar sigue inactivo: la app lo pinta como "esperando pareja".
    const [beforeAccept] = await db
      .select({ activatedAt: spaces.activatedAt })
      .from(spaces)
      .where(eq(spaces.id, space.id));
    expect(beforeAccept?.activatedAt).toBeNull();

    const acceptedSpaceId = await acceptInvitation(db, partner.userId, created.token);
    expect(acceptedSpaceId).toBe(space.id);

    const [afterAccept] = await db
      .select({ activatedAt: spaces.activatedAt })
      .from(spaces)
      .where(eq(spaces.id, space.id));
    expect(afterAccept?.activatedAt).not.toBeNull();

    const members = await listMembers(db, space.id);
    expect(members.map((member) => member.userId).sort()).toEqual(
      [owner.userId, partner.userId].sort(),
    );
  });

  it("prevents a couple member from creating a second couple space", async () => {
    const { partner, space } = await spaceWithPartner("single-couple-member");

    await expect(coupleSpace(partner.userId)).rejects.toMatchObject({
      code: "23514",
      constraint: "space_members_one_active_couple_per_user",
    });

    const coupleSpaces = (await listActiveSpaces(db, partner.userId)).filter(
      (candidate) => candidate.type === "couple",
    );
    expect(coupleSpaces.map((candidate) => candidate.id)).toEqual([space.id]);
  });

  it("does not create an invitation for an account that already has a couple space", async () => {
    const { partner } = await spaceWithPartner("single-couple-invitee");
    const otherOwner = await person("single-couple-other-owner");
    const otherSpace = await coupleSpace(otherOwner.userId);

    await expect(
      createInvitation(db, {
        spaceId: otherSpace.id,
        invitedBy: otherOwner.userId,
        email: partner.email,
        role: "member",
      }),
    ).rejects.toThrow("COUPLE_SPACE_LIMIT");

    expect(await listInvitations(db, otherSpace.id)).toHaveLength(0);
  });

  it("serializes concurrent acceptances so only one couple membership wins", async () => {
    const firstOwner = await person("concurrent-couple-owner-a");
    const secondOwner = await person("concurrent-couple-owner-b");
    const partner = await person("concurrent-couple-partner");
    const firstSpace = await coupleSpace(firstOwner.userId);
    const secondSpace = await coupleSpace(secondOwner.userId);
    const firstInvitation = await createInvitation(db, {
      spaceId: firstSpace.id,
      invitedBy: firstOwner.userId,
      email: partner.email,
      role: "member",
    });
    const secondInvitation = await createInvitation(db, {
      spaceId: secondSpace.id,
      invitedBy: secondOwner.userId,
      email: partner.email,
      role: "member",
    });

    const results = await Promise.allSettled([
      acceptInvitation(db, partner.userId, firstInvitation.token),
      acceptInvitation(db, partner.userId, secondInvitation.token),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(
      (await listActiveSpaces(db, partner.userId)).filter(
        (candidate) => candidate.type === "couple",
      ),
    ).toHaveLength(1);
  });

  it("keeps an invitation to an email without an account pending, and links it on bootstrap", async () => {
    const owner = await person("inv-future");
    const space = await coupleSpace(owner.userId);
    const futureEmail = `itest-future-${Date.now()}@integration.test`;

    // La fuente de verdad es `space_invitations`, no el usuario: se puede
    // invitar a alguien que todavía no se ha registrado.
    const created = await createInvitation(db, {
      spaceId: space.id,
      invitedBy: owner.userId,
      email: futureEmail,
      role: "member",
    });
    expect(created.inviteeUserId).toBeNull();

    // Esa persona se registra después con el mismo correo.
    const [newcomer] = await db
      .insert(user)
      .values({
        id: `${TEST_USER_PREFIX}future-${Date.now()}`,
        name: "Futuro",
        email: futureEmail,
        emailVerified: true,
      })
      .returning({ id: user.id });
    registerTestUser(newcomer!.id);
    const currentUser = await findCurrentUser(db, newcomer!.id);
    await bootstrapAccount(db, currentUser!, "Europe/Madrid");

    // El bootstrap vincula las invitaciones pendientes de su correo.
    const incoming = await listIncomingInvitations(db, newcomer!.id, futureEmail);
    expect(incoming.map((invitation) => invitation.id)).toContain(created.invitation.id);
  });

  it("allows only one pending invitation per space and email", async () => {
    const owner = await person("inv-same-email");
    const partner = await person("inv-same-email-partner");
    const space = await coupleSpace(owner.userId);
    const input = {
      spaceId: space.id,
      invitedBy: owner.userId,
      email: partner.email,
      role: "member" as const,
    };

    await createInvitation(db, input);
    await expect(createInvitation(db, input)).rejects.toThrow("INVITATION_ALREADY_PENDING");
  });

  it("allows inviting two different people to the same space", async () => {
    const owner = await person("inv-two-people");
    const first = await person("inv-two-people-a");
    const second = await person("inv-two-people-b");
    const space = await createSpaceWithOwner(db, owner.userId, {
      name: "Piso",
      type: "other",
      currency: "EUR",
      timezone: "Europe/Madrid",
    });

    await createInvitation(db, { spaceId: space.id, invitedBy: owner.userId, email: first.email, role: "member" });
    // El límite es por correo, no por espacio: un piso compartido invita a varias personas.
    await expect(
      createInvitation(db, { spaceId: space.id, invitedBy: owner.userId, email: second.email, role: "member" }),
    ).resolves.toMatchObject({ inviteeUserId: second.userId });
  });

  it("stores only the hash of the token and masks the email in the preview", async () => {
    const owner = await person("inv-token-owner");
    const partner = await person("inv-token-partner");
    const space = await coupleSpace(owner.userId);

    const created = await createInvitation(db, {
      spaceId: space.id,
      invitedBy: owner.userId,
      email: partner.email,
      role: "member",
    });

    const [stored] = await db
      .select({ tokenHash: spaceInvitations.tokenHash })
      .from(spaceInvitations)
      .where(eq(spaceInvitations.id, created.invitation.id));
    expect(stored?.tokenHash).not.toBe(created.token);
    expect(stored?.tokenHash).toMatch(/^[a-f0-9]{64}$/);

    const preview = await previewInvitation(db, created.token);
    expect(preview.status).toBe("pending");
    if (preview.status === "pending") {
      expect(preview.spaceName).toBe("Juntos");
      expect(preview.invitedEmailMasked).toContain("***@");
      expect(preview.invitedEmailMasked).not.toBe(partner.email);
    }
  });

  it("rejects a revoked invitation and reports it as revoked in an active space", async () => {
    const { owner, space } = await spaceWithPartner("inv-revoke");
    const thirdParty = await person("inv-revoke-third");

    const created = await createInvitation(db, {
      spaceId: space.id,
      invitedBy: owner.userId,
      email: thirdParty.email,
      role: "member",
    });
    expect(await revokeInvitation(db, space.id, created.invitation.id)).toBe(true);

    await expect(acceptInvitation(db, thirdParty.userId, created.token)).resolves.toBeUndefined();
    expect((await previewInvitation(db, created.token)).status).toBe("revoked");
    // Revocar dos veces no vuelve a cambiar nada.
    expect(await revokeInvitation(db, space.id, created.invitation.id)).toBe(false);
  });

  it("revoking an invitation on an unactivated couple space deletes the space", async () => {
    const owner = await person("inv-revoke-couple-owner");
    const partner = await person("inv-revoke-couple-partner");
    const space = await coupleSpace(owner.userId);

    const created = await createInvitation(db, {
      spaceId: space.id,
      invitedBy: owner.userId,
      email: partner.email,
      role: "member",
    });

    expect(await revokeInvitation(db, space.id, created.invitation.id)).toBe(true);

    // El espacio y membresías quedaron eliminados de la base de datos
    const remaining = await db.select().from(spaces).where(eq(spaces.id, space.id));
    expect(remaining).toHaveLength(0);

    const activeSpaces = await listActiveSpaces(db, owner.userId);
    expect(activeSpaces.some((s) => s.id === space.id)).toBe(false);

    // Puede crear otro espacio de pareja sin conflicto de unicidad
    await expect(coupleSpace(owner.userId)).resolves.toBeDefined();
  });

  it("excludes unactivated couple spaces from listActiveSpaces if they have no pending invitation", async () => {
    const owner = await person("no-inv-couple-owner");
    const space = await coupleSpace(owner.userId);

    // Sin invitación enviada, no se lista en espacios activos
    const activeSpaces = await listActiveSpaces(db, owner.userId);
    expect(activeSpaces.some((s) => s.id === space.id)).toBe(false);
  });

  it("replaces an unactivated orphaned couple space when creating a new couple space without limit conflict", async () => {
    const owner = await person("orphan-replace-owner");
    const space1 = await coupleSpace(owner.userId);

    // Sin invitación enviada, el espacio está huérfano.
    // Al intentar crear otro espacio de pareja, debe eliminar el huérfano y tener éxito.
    const space2 = await coupleSpace(owner.userId);
    expect(space2.id).toBeDefined();
    expect(space2.id).not.toBe(space1.id);

    const remaining = await db.select().from(spaces).where(eq(spaces.id, space1.id));
    expect(remaining).toHaveLength(0);
  });

  it("declining an invitation on an unactivated couple space deletes the space", async () => {
    const owner = await person("inv-decline-owner");
    const partner = await person("inv-decline-partner");
    const space = await coupleSpace(owner.userId);

    const created = await createInvitation(db, {
      spaceId: space.id,
      invitedBy: owner.userId,
      email: partner.email,
      role: "member",
    });

    expect(await declineInvitation(db, partner.userId, partner.email, created.invitation.id)).toBe(true);

    // El espacio quedó eliminado de la base de datos
    const remaining = await db.select().from(spaces).where(eq(spaces.id, space.id));
    expect(remaining).toHaveLength(0);

    // El creador puede volver a crear otro espacio de pareja sin conflicto
    await expect(coupleSpace(owner.userId)).resolves.toBeDefined();
  });

  it("the expiry sweep does not delete a couple space that is still waiting for its first invitation", async () => {
    // Crear un espacio de pareja e invitar son dos pasos. Si el cron pasa entre
    // ambos, el espacio recién creado no tiene invitación pendiente todavía.
    const fresh = await person("inv-sweep-fresh");
    const freshSpace = await coupleSpace(fresh.userId);

    const owner = await person("inv-sweep-owner");
    const partner = await person("inv-sweep-partner");
    const staleSpace = await coupleSpace(owner.userId);
    const created = await createInvitation(db, { spaceId: staleSpace.id, invitedBy: owner.userId, email: partner.email, role: "member" });
    await db.update(spaceInvitations).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(spaceInvitations.id, created.invitation.id));

    await expireStaleInvitations(db);

    expect(await db.select({ id: spaces.id }).from(spaces).where(eq(spaces.id, staleSpace.id))).toHaveLength(0);
    expect(await db.select({ id: spaces.id }).from(spaces).where(eq(spaces.id, freshSpace.id))).toHaveLength(1);
  });

  it("sweeps an expired invitation out of the pending lists and cleans up the unactivated space", async () => {
    const owner = await person("inv-expire-owner");
    const partner = await person("inv-expire-partner");
    const space = await coupleSpace(owner.userId);

    const created = await createInvitation(db, {
      spaceId: space.id,
      invitedBy: owner.userId,
      email: partner.email,
      role: "member",
    });
    await db
      .update(spaceInvitations)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(spaceInvitations.id, created.invitation.id));

    // Aún sin barrer, la fecha manda sobre el estado guardado.
    expect((await listInvitations(db, space.id))[0]?.status).toBe("expired");
    expect(await listIncomingInvitations(db, partner.userId, partner.email)).toHaveLength(0);
    await expect(acceptInvitation(db, partner.userId, created.token)).resolves.toBeUndefined();

    expect(await expireStaleInvitations(db)).toBeGreaterThanOrEqual(1);
    const [swept] = await db
      .select({ status: spaceInvitations.status })
      .from(spaceInvitations)
      .where(eq(spaceInvitations.id, created.invitation.id));
    // Al ser un espacio de pareja no activado, el espacio y sus invitaciones se eliminaron en cascada
    expect(swept).toBeUndefined();

    // El espacio huérfano no activado fue eliminado de la base
    const remaining = await db.select().from(spaces).where(eq(spaces.id, space.id));
    expect(remaining).toHaveLength(0);

    // El creador puede volver a crear otro espacio de pareja sin conflicto
    await expect(coupleSpace(owner.userId)).resolves.toBeDefined();
  });
});

describe("member management CTEs against PostgreSQL", () => {
  it("keeps the ownership transfer requirement for other spaces", async () => {
    const owner = await person("other-last-owner");
    const space = await createSpaceWithOwner(db, owner.userId, {
      name: "Otro",
      type: "other",
      currency: "EUR",
      timezone: "Europe/Madrid",
    });

    expect(await leaveSpace(db, { spaceId: space.id, userId: owner.userId })).toBe(false);
    expect(await db.select().from(spaces).where(eq(spaces.id, space.id))).toHaveLength(1);
  });

  it("never lets the last owner demote or remove themselves, but lets them leave the couple space", async () => {
    const { owner, partner, space, memberIdOf } = await spaceWithPartner("last-owner");

    expect(
      await setMemberRole(db, {
        spaceId: space.id,
        actorId: owner.userId,
        memberId: memberIdOf(owner.userId),
        role: "member",
      }),
    ).toBe(false);
    expect(
      await removeMember(db, {
        spaceId: space.id,
        actorId: owner.userId,
        memberId: memberIdOf(owner.userId),
      }),
    ).toBe(false);
    expect(await leaveSpace(db, { spaceId: space.id, userId: owner.userId })).toBe(true);
    expect((await listMembers(db, space.id)).map((member) => [member.userId, member.role]))
      .toEqual([[partner.userId, "owner"]]);
    expect(await leaveSpace(db, { spaceId: space.id, userId: partner.userId })).toBe(true);
    expect(await db.select().from(spaces).where(eq(spaces.id, space.id))).toHaveLength(0);
  });

  it("stops a member from promoting themselves or removing the owner", async () => {
    const { owner, partner, space, memberIdOf } = await spaceWithPartner("member-privs");

    expect(
      await setMemberRole(db, {
        spaceId: space.id,
        actorId: partner.userId,
        memberId: memberIdOf(partner.userId),
        role: "owner",
      }),
    ).toBe(false);
    expect(
      await removeMember(db, {
        spaceId: space.id,
        actorId: partner.userId,
        memberId: memberIdOf(owner.userId),
      }),
    ).toBe(false);
  });

  it("lets a member leave, and frees the couple slot for a new space", async () => {
    const { owner, partner, space } = await spaceWithPartner("member-leaves");

    expect(await leaveSpace(db, { spaceId: space.id, userId: partner.userId })).toBe(true);

    const remaining = await db
      .select({ status: spaceMembers.status })
      .from(spaceMembers)
      .where(and(eq(spaceMembers.spaceId, space.id), eq(spaceMembers.userId, partner.userId)));
    expect(remaining[0]?.status).toBe("left");
    expect(await listMembers(db, space.id)).toHaveLength(1);
    expect(await leaveSpace(db, { spaceId: space.id, userId: owner.userId })).toBe(true);
    expect(await db.select().from(spaces).where(eq(spaces.id, space.id))).toHaveLength(0);
    expect(await leaveSpace(db, { spaceId: space.id, userId: owner.userId })).toBe(false);
  });

  it("lets the owner transfer ownership and then step down", async () => {
    const { owner, partner, space, memberIdOf } = await spaceWithPartner("transfer");

    expect(
      await setMemberRole(db, {
        spaceId: space.id,
        actorId: owner.userId,
        memberId: memberIdOf(partner.userId),
        role: "owner",
      }),
    ).toBe(true);
    // Con dos propietarios activos, el original ya puede salir.
    expect(await leaveSpace(db, { spaceId: space.id, userId: owner.userId })).toBe(true);
  });
});

describe("member management under concurrency", () => {
  async function activeOwners(spaceId: string) {
    const rows = await db
      .select({ id: spaceMembers.id })
      .from(spaceMembers)
      .where(and(eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.status, "active"), eq(spaceMembers.role, "owner")));
    return rows.length;
  }

  async function twoOwners(label: string) {
    const setup = await spaceWithPartner(label);
    await setMemberRole(db, { spaceId: setup.space.id, actorId: setup.owner.userId, memberId: setup.memberIdOf(setup.partner.userId), role: "owner" });
    return setup;
  }

  it("deletes the couple space when both owners leave at once", async () => {
    for (let round = 0; round < 8; round += 1) {
      const { owner, partner, space } = await twoOwners(`race-leave-${round}`);
      expect(await Promise.all([
        leaveSpace(db, { spaceId: space.id, userId: owner.userId }),
        leaveSpace(db, { spaceId: space.id, userId: partner.userId }),
      ])).toEqual([true, true]);
      expect(await db.select().from(spaces).where(eq(spaces.id, space.id))).toHaveLength(0);
    }
  });

  it("waits for the same space lock a country change takes before deciding", async () => {
    // `leave_incompatible_shared_spaces` (cambio de país) bloquea la fila del
    // espacio con FOR UPDATE y elige sucesor. Si "salir" no espera ese mismo
    // bloqueo, los dos pueden decidir sobre una foto vieja y dejar el espacio
    // sin propietario. Se retiene el bloqueo como lo haría el trigger.
    const { partner, space } = await twoOwners("lock-country");
    const holder = new pg.Client({ connectionString: databaseUrlForEngine() });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM spaces WHERE id = $1 FOR UPDATE", [space.id]);
      let settled = false;
      const leaving = leaveSpace(db, { spaceId: space.id, userId: partner.userId }).finally(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(settled).toBe(false);
      await holder.query("COMMIT");
      expect(await leaving).toBe(true);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
    }
  });

  it("never leaves a space without an owner when both owners demote themselves at once", async () => {
    for (let round = 0; round < 8; round += 1) {
      const { owner, partner, space, memberIdOf } = await twoOwners(`race-demote-${round}`);
      await Promise.all([
        setMemberRole(db, { spaceId: space.id, actorId: owner.userId, memberId: memberIdOf(owner.userId), role: "member" }),
        setMemberRole(db, { spaceId: space.id, actorId: partner.userId, memberId: memberIdOf(partner.userId), role: "member" }),
      ]);
      expect(await activeOwners(space.id)).toBe(1);
    }
  });
});

describe("account deletion keeps shared spaces governable", () => {
  async function rolesOf(spaceId: string) {
    const rows = await db
      .select({ userId: spaceMembers.userId, role: spaceMembers.role })
      .from(spaceMembers)
      .where(and(eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.status, "active")));
    return rows;
  }

  it("hands ownership to the remaining partner when the only owner deletes the account", async () => {
    const { owner, partner, space } = await spaceWithPartner("delete-owner");
    await deleteAccount(db, owner.userId);
    expect(await rolesOf(space.id)).toEqual([{ userId: partner.userId, role: "owner" }]);
  });

  it("hands ownership to the remaining partner when the only owner erases their data", async () => {
    const { owner, partner, space } = await spaceWithPartner("erase-owner");
    await deleteAccountData(db, owner.userId);
    expect(await rolesOf(space.id)).toEqual([{ userId: partner.userId, role: "owner" }]);
  });

  it("leaves roles alone when another owner remains", async () => {
    const { owner, partner, space, memberIdOf } = await spaceWithPartner("delete-coowner");
    const third = await person("delete-coowner-third");
    const created = await createInvitation(db, { spaceId: space.id, invitedBy: owner.userId, email: third.email, role: "member" });
    await acceptInvitation(db, third.userId, created.token).catch(() => undefined);
    await setMemberRole(db, { spaceId: space.id, actorId: owner.userId, memberId: memberIdOf(partner.userId), role: "owner" });

    await deleteAccount(db, owner.userId);

    const roles = await rolesOf(space.id);
    expect(roles.find((row) => row.userId === partner.userId)?.role).toBe("owner");
    expect(roles.filter((row) => row.role === "owner")).toHaveLength(1);
  });
});

describe("erasing my data removes what lives outside the spaces", () => {
  it("deletes custom rates, imports in shared spaces, merchant votes and other sessions", async () => {
    const { owner, partner, space } = await spaceWithPartner("erase-extra");
    const merchant = `erase-extra-merchant-${Date.now()}`;
    const now = new Date();
    const later = new Date(Date.now() + 3600_000);
    await db.insert(customExchangeRates).values({ userId: owner.userId, countryCode: "VE", name: "Mía", baseCurrency: "USD", quoteCurrency: "VES", rate: "50" });
    await db.insert(importBatches).values({ userId: owner.userId, spaceId: space.id, sourceType: "csv", status: "needs_review" });
    await db.insert(merchantFeedbackVotes).values([
      { userId: owner.userId, countryCode: "VE", normalizedMerchant: merchant, canonicalCategoryKey: "groceries", confirmations: 2 },
      { userId: partner.userId, countryCode: "VE", normalizedMerchant: merchant, canonicalCategoryKey: "groceries", confirmations: 1 },
    ]);
    await db.insert(merchantFeedbackAggregates).values({ countryCode: "VE", normalizedMerchant: merchant, canonicalCategoryKey: "groceries", uniqueUsers: 2, totalConfirmations: 3 });
    await db.insert(session).values([
      { id: `${owner.userId}-current`, token: `${owner.userId}-current`, userId: owner.userId, expiresAt: later, createdAt: now, updatedAt: now },
      { id: `${owner.userId}-other`, token: `${owner.userId}-other`, userId: owner.userId, expiresAt: later, createdAt: now, updatedAt: now },
      { id: `${partner.userId}-s`, token: `${partner.userId}-s`, userId: partner.userId, expiresAt: later, createdAt: now, updatedAt: now },
    ]);

    await deleteAccountData(db, owner.userId, { keepSessionId: `${owner.userId}-current` });

    expect(await db.select().from(customExchangeRates).where(eq(customExchangeRates.userId, owner.userId))).toEqual([]);
    // El espacio compartido sobrevive para la pareja; la importación de la persona no.
    expect(await db.select().from(spaces).where(eq(spaces.id, space.id))).toHaveLength(1);
    expect(await db.select().from(importBatches).where(eq(importBatches.userId, owner.userId))).toEqual([]);
    expect(await db.select().from(merchantFeedbackVotes).where(eq(merchantFeedbackVotes.userId, owner.userId))).toEqual([]);
    const [aggregate] = await db.select().from(merchantFeedbackAggregates).where(eq(merchantFeedbackAggregates.normalizedMerchant, merchant));
    expect(aggregate).toMatchObject({ uniqueUsers: 1, totalConfirmations: 1 });
    // Otro dispositivo queda fuera (401); el que pidió el borrado sigue dentro.
    const sessions = await db.select({ id: session.id }).from(session).where(eq(session.userId, owner.userId));
    expect(sessions.map((row) => row.id)).toEqual([`${owner.userId}-current`]);
    expect(await db.select().from(session).where(eq(session.userId, partner.userId))).toHaveLength(1);

    await db.delete(merchantFeedbackVotes).where(eq(merchantFeedbackVotes.normalizedMerchant, merchant));
    await db.delete(merchantFeedbackAggregates).where(eq(merchantFeedbackAggregates.normalizedMerchant, merchant));
  });

  it("drops an aggregate whose only voter erases their data", async () => {
    const owner = await person("erase-sole-voter");
    const merchant = `erase-sole-merchant-${Date.now()}`;
    await db.insert(merchantFeedbackVotes).values({ userId: owner.userId, countryCode: "VE", normalizedMerchant: merchant, canonicalCategoryKey: "fuel", confirmations: 1 });
    await db.insert(merchantFeedbackAggregates).values({ countryCode: "VE", normalizedMerchant: merchant, canonicalCategoryKey: "fuel", uniqueUsers: 1, totalConfirmations: 1 });

    await deleteAccountData(db, owner.userId);

    expect(await db.select().from(merchantFeedbackAggregates).where(eq(merchantFeedbackAggregates.normalizedMerchant, merchant))).toEqual([]);
  });
});

describe("cancelling pending couple space against PostgreSQL", () => {
  it("cancels pending couple space, deletes the space from database, and frees the creator to create a new couple space", async () => {
    const owner = await person("cancel-owner");
    const partner = await person("cancel-partner");
    const space = await coupleSpace(owner.userId);
    expect(space.activatedAt).toBeNull();

    const created = await createInvitation(db, {
      spaceId: space.id,
      invitedBy: owner.userId,
      email: partner.email,
      role: "member",
    });

    const activeBefore = await listActiveSpaces(db, owner.userId);
    expect(activeBefore.some((s) => s.id === space.id)).toBe(true);

    const result = await cancelPendingCoupleSpace(db, {
      spaceId: space.id,
      userId: owner.userId,
    });
    expect(result).toEqual({ success: true });

    // El espacio ya no existe en la base
    const storedSpaces = await db.select().from(spaces).where(eq(spaces.id, space.id));
    expect(storedSpaces).toHaveLength(0);

    // Tampoco existe en el listado de espacios activos
    const activeAfter = await listActiveSpaces(db, owner.userId);
    expect(activeAfter.some((s) => s.id === space.id)).toBe(false);

    // Sus membresías se eliminaron
    const storedMembers = await db.select().from(spaceMembers).where(eq(spaceMembers.spaceId, space.id));
    expect(storedMembers).toHaveLength(0);

    // La invitación ya no se puede aceptar
    const accepted = await acceptInvitation(db, partner.userId, created.token);
    expect(accepted).toBeUndefined();

    // El creador puede volver a crear otro espacio de pareja inmediatamente (liberó el índice único)
    const newSpace = await coupleSpace(owner.userId);
    expect(newSpace.id).toBeDefined();
    expect(newSpace.id).not.toBe(space.id);
  });

  it("refuses cancellation if user is not the owner", async () => {
    const owner = await person("cancel-stranger-owner");
    const stranger = await person("cancel-stranger");
    const space = await coupleSpace(owner.userId);

    const result = await cancelPendingCoupleSpace(db, {
      spaceId: space.id,
      userId: stranger.userId,
    });
    expect(result).toEqual({ success: false, code: "FORBIDDEN" });

    // El espacio sigue existiendo
    const storedSpaces = await db.select().from(spaces).where(eq(spaces.id, space.id));
    expect(storedSpaces).toHaveLength(1);
  });

  it("refuses cancellation if the space was already activated by partner acceptance", async () => {
    const { owner, space } = await spaceWithPartner("cancel-active");
    const [stored] = await db.select({ activatedAt: spaces.activatedAt }).from(spaces).where(eq(spaces.id, space.id));
    expect(stored?.activatedAt).not.toBeNull();

    const result = await cancelPendingCoupleSpace(db, {
      spaceId: space.id,
      userId: owner.userId,
    });
    expect(result).toEqual({ success: false, code: "INVALID_REQUEST" });

    // El espacio sigue existiendo
    const storedSpaces = await db.select().from(spaces).where(eq(spaces.id, space.id));
    expect(storedSpaces).toHaveLength(1);
  });

  it("refuses cancellation on a personal space", async () => {
    const owner = await person("cancel-personal");
    const state = await getAccountState(db, owner.userId);
    const personalSpaceId = state.personalSpaceId!;

    const result = await cancelPendingCoupleSpace(db, {
      spaceId: personalSpaceId,
      userId: owner.userId,
    });
    expect(result).toEqual({ success: false, code: "INVALID_REQUEST" });
  });
});
