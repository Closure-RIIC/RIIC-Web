import "@tanstack/react-start/server-only";

import { and, eq, inArray, sql } from "drizzle-orm";
import { getDatabase } from "@riic/platform-server/db";
import { agentUserMemoryArchive, agentUserProfile } from "@riic/platform-server/db/schema";
import { PROFILE_LIMITS, emptyUserProfile, normalizeUserProfile, type ProfileFact, type UserProfile } from "./core.ts";

/**
 * 冷热分离：
 * - 主画像（agent_user_profile）只放活跃内容，每轮对话都读，体积不随使用时长增长；
 * - 已归档 / 已退休的事实放冷存储（agent_user_memory_archive），只在写入事实与检索记忆时读。
 * 核心规则（core.ts）不感知这层拆分：需要时把冷数据并回 facts，处理完再拆开。
 */
const isCold = (fact: ProfileFact) => !!fact.archivedAt || !!fact.supersededAt;

type Db = ReturnType<typeof getDatabase>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

async function readArchive(db: Db | Tx, userId: string): Promise<ProfileFact[]> {
  const rows = await db
    .select({ fact: agentUserMemoryArchive.fact })
    .from(agentUserMemoryArchive)
    .where(eq(agentUserMemoryArchive.userId, userId));
  // 借 normalize 补齐旧字段、丢掉坏数据。
  return normalizeUserProfile({ ...emptyUserProfile(), facts: rows.map((row) => row.fact) }).facts;
}

/** 只读主画像（每轮注入用）：不存在时返回空画像，不建行。 */
export async function loadUserProfile(userId: string): Promise<UserProfile> {
  const [row] = await getDatabase()
    .select({ profile: agentUserProfile.profile })
    .from(agentUserProfile)
    .where(eq(agentUserProfile.userId, userId))
    .limit(1);
  return row ? normalizeUserProfile(row.profile) : emptyUserProfile();
}

/** 主画像 + 冷存储（检索记忆用）。 */
export async function loadUserProfileWithArchive(userId: string): Promise<UserProfile> {
  const profile = await loadUserProfile(userId);
  const known = new Set(profile.facts.map((fact) => fact.id));
  profile.facts.push(...(await readArchive(getDatabase(), userId)).filter((fact) => !known.has(fact.id)));
  return profile;
}

/** 冷存储里有多少条（给"你记得我什么"一个总数，不读内容）。 */
export async function countArchivedMemories(userId: string): Promise<number> {
  const [row] = await getDatabase()
    .select({ count: sql<number>`count(*)::int` })
    .from(agentUserMemoryArchive)
    .where(eq(agentUserMemoryArchive.userId, userId));
  return row?.count ?? 0;
}

/**
 * 读-改-写在同一事务里完成并锁住该用户的画像行：一轮对话里模型可能并行发起多次写入，
 * 不加锁会互相覆盖。冷存储也只在持有这把锁时修改，所以同样是串行的。
 * mutate 返回 changed=false 时不改写画像（行可能已以空画像建出）。
 * withArchive：写入事实时需要——再次提到的旧记忆要从冷存储捞回来，而不是另记一条重复的。
 * 只读场景请用 loadUserProfile，避免为从不写入的用户建行。
 */
export async function updateUserProfile<T>(
  userId: string,
  mutate: (profile: UserProfile) => { changed: boolean; result: T },
  options: { withArchive?: boolean } = {},
): Promise<T> {
  return getDatabase().transaction(async (tx) => {
    // 先确保行存在，才能用 FOR UPDATE 串行化首次写入。
    await tx.insert(agentUserProfile)
      .values({ userId, profile: emptyUserProfile() })
      .onConflictDoNothing({ target: agentUserProfile.userId });
    const [row] = await tx
      .select({ profile: agentUserProfile.profile })
      .from(agentUserProfile)
      .where(eq(agentUserProfile.userId, userId))
      .for("update")
      .limit(1);
    const profile = normalizeUserProfile(row?.profile);
    // 冷存储里原样读出的内容（序列化快照）：写回时只写真正变了的，不把整个冷存储重写一遍。
    const coldBefore = new Map<string, string>();
    if (options.withArchive) {
      const known = new Set(profile.facts.map((fact) => fact.id));
      for (const fact of await readArchive(tx, userId)) {
        if (known.has(fact.id)) continue;
        coldBefore.set(fact.id, JSON.stringify(fact));
        profile.facts.push(fact);
      }
    }
    const { changed, result } = mutate(profile);
    // 主画像里遗留的冷数据（旧版本写进来的）也一并迁出，所以没有 changed 也要检查。
    const cold = profile.facts.filter(isCold);
    const live = profile.facts.filter((fact) => !isCold(fact));
    const revived = live.filter((fact) => coldBefore.has(fact.id)).map((fact) => fact.id);
    const coldToWrite = cold.filter((fact) => coldBefore.get(fact.id) !== JSON.stringify(fact));
    if (!changed && coldToWrite.length === 0 && revived.length === 0) return result;

    if (coldToWrite.length) {
      await tx.insert(agentUserMemoryArchive)
        .values(coldToWrite.map((fact) => ({ userId, factId: fact.id, fact, archivedAt: new Date(fact.archivedAt ?? fact.supersededAt!) })))
        .onConflictDoUpdate({
          target: [agentUserMemoryArchive.userId, agentUserMemoryArchive.factId],
          set: { fact: sql`excluded.fact`, archivedAt: sql`excluded.archived_at` },
        });
    }
    if (revived.length) {
      await tx.delete(agentUserMemoryArchive)
        .where(and(eq(agentUserMemoryArchive.userId, userId), inArray(agentUserMemoryArchive.factId, revived)));
    }
    // 冷存储的兜底上限：只保护存储，超出时丢最早归档的。
    if (coldToWrite.length) await tx.execute(sql`
      DELETE FROM ${agentUserMemoryArchive}
      WHERE ${agentUserMemoryArchive.userId} = ${userId}
        AND ${agentUserMemoryArchive.factId} IN (
          SELECT ${agentUserMemoryArchive.factId} FROM ${agentUserMemoryArchive}
          WHERE ${agentUserMemoryArchive.userId} = ${userId}
          ORDER BY ${agentUserMemoryArchive.archivedAt} DESC
          OFFSET ${PROFILE_LIMITS.factHardCap}
        )`);
    profile.facts = live;
    await tx.update(agentUserProfile)
      .set({ profile, updatedAt: sql`now()` })
      .where(eq(agentUserProfile.userId, userId));
    return result;
  });
}

/** 清空该用户的全部画像与记忆（含冷存储）。账号本身不受影响。 */
export async function deleteUserMemory(userId: string): Promise<{ archived: number; hadProfile: boolean }> {
  return getDatabase().transaction(async (tx) => {
    const archived = await tx.delete(agentUserMemoryArchive)
      .where(eq(agentUserMemoryArchive.userId, userId))
      .returning({ factId: agentUserMemoryArchive.factId });
    const profile = await tx.delete(agentUserProfile)
      .where(eq(agentUserProfile.userId, userId))
      .returning({ userId: agentUserProfile.userId });
    return { archived: archived.length, hadProfile: profile.length > 0 };
  });
}

/** 删除一条冷存储记忆（用户在"我的记忆"里删掉一条已归档的事实）。 */
export async function deleteArchivedMemory(userId: string, factId: string): Promise<boolean> {
  const rows = await getDatabase().delete(agentUserMemoryArchive)
    .where(and(eq(agentUserMemoryArchive.userId, userId), eq(agentUserMemoryArchive.factId, factId)))
    .returning({ factId: agentUserMemoryArchive.factId });
  return rows.length > 0;
}
