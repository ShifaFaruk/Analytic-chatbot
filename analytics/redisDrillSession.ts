import { DrillContext } from "./drillContext";
import { redisClient } from "./redisClient";

export const getDrillSession = async (redisKey: string) => {
  const session = await redisClient.get(redisKey);
  return session ? JSON.parse(session) : null;
};

export const setDrillSession = async (redisKey: string, context: DrillContext) => {
  await redisClient.set(redisKey, JSON.stringify(context), {
    EX: 3600
  });
};