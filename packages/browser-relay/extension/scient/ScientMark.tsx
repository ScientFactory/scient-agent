import type { ReactNode } from "react";

/** The panel loads symbol.svg from the same folder as the profile-sharing page. */
export function ScientMark({ size }: { size: number }): ReactNode {
	return <img className="sh-mark" src="scient/symbol.svg" width={size} height={size} alt="" />;
}
