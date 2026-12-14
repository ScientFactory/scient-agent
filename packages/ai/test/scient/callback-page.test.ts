import { runInNewContext } from "node:vm";
import { describe, expect, it } from "bun:test";
import { brandCallbackPage } from "../../src/scient/callback-page";
import template from "../../src/registry/oauth/oauth.html" with { type: "text" };
import { OAuthCallbackFlow } from "@oh-my-pi/pi-ai/registry/oauth/callback-server";
import type { OAuthAuthInfo, OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";
import { SCIENT_AGENT_SYMBOL_SVG } from "@oh-my-pi/pi-utils/scient/brand";

class PageProbeFlow extends OAuthCallbackFlow {
	async generateAuthUrl(state: string, redirectUri: string): Promise<{ url: string }> {
		const url = new URL("https://provider.example.com/authorize");
		url.searchParams.set("redirect_uri", redirectUri);
		url.searchParams.set("state", state);
		return { url: url.toString() };
	}

	async exchangeToken(code: string): Promise<OAuthCredentials> {
		return { access: code, refresh: "refresh", expires: Date.now() + 60_000 };
	}
}

/** Oh My Pi's mark, drawn by the page before Scient Agent had its own. */
const OH_MY_PI_MARK = "M10 14h44v9H43v33h-9V23h-9v22h-9V23H10z";

describe("sign-in callback page", () => {
	it("shows Scient Agent's symbol after a sign-in, and not the π mark it showed before", async () => {
		const abort = new AbortController();
		const authFired = Promise.withResolvers<OAuthAuthInfo>();
		const flow = new PageProbeFlow(
			{ onAuth: info => authFired.resolve(info), signal: abort.signal },
			{ preferredPort: 0 },
		);
		const login = flow.login();
		void login.catch(() => undefined);
		const authUrl = new URL((await authFired.promise).url);
		const redirectUri = authUrl.searchParams.get("redirect_uri");
		const state = authUrl.searchParams.get("state");
		if (!redirectUri || !state) throw new Error("the flow did not advertise its callback parameters");
		try {
			const page = await (await fetch(`${redirectUri}?code=code&state=${encodeURIComponent(state)}`)).text();
			expect(page).toContain(SCIENT_AGENT_SYMBOL_SVG);
			expect(page).not.toContain(OH_MY_PI_MARK);
			// Scient's accent, which the page's own variables give way to.
			expect(page).toContain("--accent-a: #5ba2c2;");
		} finally {
			abort.abort("test cleanup");
			await login.catch(() => undefined);
		}
	});
});

it("offers only an explicit desktop return address and sends no callback data", () => {
	const destination = "http://127.0.0.1:42210/return/7a6b0972e8f044ea8cd614a058c1c092";
	const html = brandCallbackPage(template as unknown as string, destination);
	expect(html).toContain("Return to Scient");
	expect(html).toContain(destination);
	expect(html).not.toContain("__OAUTH_STATE__");
	expect(html).toContain('status === "connected"');
	expect(html).toContain('referrerPolicy: "no-referrer"');
	expect(html).toContain('credentials: "omit"');
	expect(html).toContain("window.close()");
	for (const invalid of [undefined, destination + "?x", destination.replace("127.0.0.1", "example.org")]) {
		expect(brandCallbackPage(template as unknown as string, invalid)).not.toContain("Return to Scient");
	}
});

describe("desktop callback verification", () => {
	for (const status of ["connected", "failed", "unavailable"]) {
		it(`waits for desktop verification before attempting to close (${status})`, async () => {
			const destination = "http://127.0.0.1:42210/return/" + "d".repeat(32);
			const html = brandCallbackPage(template as unknown as string, destination);
			const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
			if (!script) throw new Error("missing desktop callback script");
			const response = Promise.withResolvers<Response>();
			const heading = { textContent: "" };
			const visits: string[] = [];
			let closes = 0;
			const result = runInNewContext(script, {
				history: { replaceState() {} },
				location: { pathname: "/callback" },
				document: {
					getElementById: (id: string) => (id === "title" ? heading : {}),
					querySelector: () => ({ action: destination }),
				},
				AbortController,
				addEventListener() {},
				window: { close: () => closes++ },
				fetch: (url: string) => {
					visits.push(url);
					return response.promise;
				},
			});
			expect(visits).toEqual([destination + "/status"]);
			expect(closes).toBe(0);
			if (status === "unavailable") response.reject(new Error("offline"));
			else response.resolve(new Response(status));
			await result;
			expect(closes).toBe(status === "connected" ? 1 : 0);
			expect(heading.textContent === "You’re signed in").toBe(status === "connected");
			expect(html).toContain("Return to Scient");
		});
	}
});
