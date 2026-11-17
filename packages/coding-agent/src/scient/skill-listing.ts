import type { Skill } from "../extensibility/skills";

/** About 4k tokens of `- name: description` lines before plugin skills are listed by plugin. */
const SKILL_LISTING_BYTES = 16_000;

function lineBytes(skill: Pick<Skill, "name" | "description">): number {
	return Buffer.byteLength(`- ${skill.name}: ${skill.description}\n`, "utf-8");
}

/**
 * Past the budget, collapses plugin and package sources, largest first, until the list fits: each
 * becomes one row with its name, its count and its exact skill names, every one still loadable as
 * skill://<name>. The person's own and project skills keep their descriptions. A row takes its
 * first skill's place, so it renders, and is attributed, like a skill.
 */
export function collapseExternalSkills(skills: Skill[]): Skill[] {
	let total = 0;
	const groups = new Map<string, Skill[]>();
	for (const skill of skills) {
		total += lineBytes(skill);
		const source = skill._source;
		if (!source?.pluginName || source.level === "project") continue;
		const key = `${source.provider}\0${source.pluginName}`;
		const group = groups.get(key) ?? [];
		group.push(skill);
		groups.set(key, group);
	}
	if (total <= SKILL_LISTING_BYTES) return skills;
	const sized = [...groups.values()].map(members => ({
		members,
		bytes: members.reduce((sum, skill) => sum + lineBytes(skill), 0),
	}));
	const rows = new Map<Skill, Skill>();
	const collapsed = new Set<Skill>();
	for (const { members, bytes } of sized.sort((a, b) => b.bytes - a.bytes)) {
		if (total <= SKILL_LISTING_BYTES) break;
		const first = members[0]!;
		const count = `${members.length} ${members.length === 1 ? "skill" : "skills"}`;
		const row = {
			...first,
			name: `${first._source!.pluginName} (${count})`,
			description: members.map(skill => skill.name).join(", "),
			filePath: first.containRoot ?? first.baseDir,
		};
		const rowBytes = lineBytes(row);
		if (rowBytes >= bytes) continue;
		total += rowBytes - bytes;
		rows.set(first, row);
		for (const skill of members) collapsed.add(skill);
	}
	return skills.flatMap(skill => rows.get(skill) ?? (collapsed.has(skill) ? [] : [skill]));
}
