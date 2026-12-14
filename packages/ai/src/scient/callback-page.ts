import { SCIENT_AGENT_SYMBOL_SVG } from "@oh-my-pi/pi-utils/scient/brand";

/** Oh My Pi's mark on the page every browser sign-in ends on (`registry/oauth/oauth.html`). */
const OMP_MARK = /<svg class="omp-mark"[\s\S]*?<\/svg>/;

/**
 * Scient's colors for the page's accents, dark and light. They override the
 * page's own variables, which its accent gradient and glows are drawn from.
 */
const SCIENT_STYLE = `<style>
	:root {
		--accent-a: #5ba2c2;
		--accent-b: #f8ac8b;
		--glow-a: rgb(91 162 194 / 0.1);
		--glow-b: rgb(248 172 139 / 0.08);
	}
	@media (prefers-color-scheme: light) {
		:root {
			--accent-a: #3b82a6;
			--accent-b: #e0835e;
			--glow-a: rgb(59 130 166 / 0.08);
			--glow-b: rgb(224 131 94 / 0.06);
		}
	}
	#app form { margin-top: 1.25rem; }
	.scient-mark { flex: none; display: block; width: 24px; height: 24px; }
	.scient-mark svg { display: block; width: 100%; height: 100%; }
</style>
`;

/**
 * The sign-in result page with Scient Agent's symbol and colors in place of
 * Oh My Pi's mark and accents. Desktop sign-ins can return to their original window.
 */
export function brandCallbackPage(template: string, desktopReturn?: string): string {
	// Only a desktop-initiated successful callback has a return address. The agent still
	// has to exchange the code, so the desktop, not the callback, confirms the account.
	if (desktopReturn && /^http:\/\/127\.0\.0\.1:[1-9]\d{3,4}\/return\/[a-f0-9]{32}$/.test(desktopReturn)) {
		template = template
			.replace("</head>", '<meta name="referrer" content="no-referrer"></head>')
			.replace('class="container"', 'class="container success"')
			.replace(
				/<div class="status" role="status">[\s\S]*?<\/body>/,
				() => `
			<div role="status">
				<h1 id="title">Checking your account…</h1>
				<p id="message">You can return to Scient while it finishes signing you in.</p>
			</div>
			<form action="${desktopReturn}" method="post">
				<button class="btn" type="submit">Return to Scient</button>
			</form>
		</div>
		<script>
			// Never send the authorization response to the desktop return listener.
			history.replaceState(null, "", location.pathname);
			const title = document.getElementById("title");
			const message = document.getElementById("message");
			const controller = new AbortController();
			addEventListener("pagehide", () => controller.abort(), { once: true });
			fetch(document.querySelector("form").action + "/status", {
				credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store",
				redirect: "error", signal: controller.signal
			}).then(response => response.ok ? response.text() : "").then(status => {
				if (controller.signal.aborted) return;
				if (status === "connected") {
					title.textContent = "You’re signed in";
					message.textContent = "You can close this tab.";
					window.close();
				} else if (status === "failed") {
					title.textContent = "Sign-in didn’t finish";
					message.textContent = "Return to Scient to try again.";
				} else {
					title.textContent = "Check sign-in in Scient";
					message.textContent = "You can close this tab.";
				}
			}).catch(() => {
				title.textContent = "Check sign-in in Scient";
				message.textContent = "You can close this tab.";
			});
		</script>
	</body>`,
			);
	}
	return template
		.replace(OMP_MARK, () => `<span class="scient-mark" aria-hidden="true">${SCIENT_AGENT_SYMBOL_SVG}</span>`)
		.replace("</head>", () => `${SCIENT_STYLE}</head>`);
}
