import { afterAll, describe, expect, it } from "vitest";
import { like } from "drizzle-orm";
import { rateLimit } from "../../src/db/schema";
import { CLIENT_ERROR_REQUEST_LIMIT, consumeClientErrorQuota } from "../../src/services/client-errors";
import { TEST_USER_PREFIX, testDb } from "./harness";

const db = testDb();

afterAll(async () => {
  await db.delete(rateLimit).where(like(rateLimit.key, `client-errors:${TEST_USER_PREFIX}%`));
});

describe("client error quota against PostgreSQL", () => {
  it("allows the hourly limit per user and then refuses, without affecting other users", async () => {
    const userId = `${TEST_USER_PREFIX}client-errors-${Date.now()}`;
    const results = await Promise.all(
      Array.from({ length: CLIENT_ERROR_REQUEST_LIMIT + 5 }, () => consumeClientErrorQuota(db, userId)),
    );
    expect(results.filter(Boolean)).toHaveLength(CLIENT_ERROR_REQUEST_LIMIT);
    expect(await consumeClientErrorQuota(db, `${userId}-other`)).toBe(true);
  });
});
