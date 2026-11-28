import { call } from "./api";
import type { MentionTarget } from "./mentions";

export async function readSkillCatalog(device: string, cwd?: string, refresh?: boolean) {
  const result = await call(device, "skills/list", {
    ...(cwd ? { cwds: [cwd] } : {}),
    ...(refresh === undefined ? {} : { forceReload: refresh }),
  });
  if (!Array.isArray(result.data)) throw new Error("Codex 返回了无效的技能列表");

  const skills: MentionTarget[] = [];
  const errors: string[] = [];
  for (const entry of result.data) {
    for (const skill of entry.skills ?? []) {
      if (skill?.enabled === false || typeof skill?.name !== "string" || !skill.name || typeof skill.path !== "string" || !skill.path) continue;
      skills.push({
        kind: "skill", name: skill.name, path: skill.path,
        label: skill.interface?.displayName || skill.name,
        detail: skill.interface?.shortDescription || skill.shortDescription || skill.description || skill.path,
      });
    }
    for (const error of entry.errors ?? []) {
      if (error.message) errors.push("技能：" + error.message);
    }
  }
  return { skills, errors };
}
