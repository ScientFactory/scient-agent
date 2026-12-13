import type { ReactNode } from "react";

/** The relay packages this file next to the profile-sharing page. */
export function ScientMark({ size }: { size: number }): ReactNode {
	return <img className="sh-mark" src="scient/symbol.svg" width={size} height={size} alt="" />;
}
