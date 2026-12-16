const form = document.querySelector("form")!;
const nameField = document.querySelector("input")!;
const button = document.querySelector("button")!;
const statusLine = document.querySelector("output")!;
const key = "scientDesktopProfile";
async function refresh() {
	const label = ((await chrome.storage.local.get(key))[key] as { name?: unknown } | undefined)?.name;
	nameField.value = typeof label === "string" ? label : "";
	nameField.disabled = !!label;
	button.textContent = label ? "Turn off access" : "Allow access";
	statusLine.textContent = label ? "Sharing this profile with Scient Desktop." : "Access is off.";
	button.disabled = false;
}
form.addEventListener("submit", async event => {
	event.preventDefault();
	const name = nameField.value.trim();
	if (!nameField.disabled && !name) {
		nameField.focus();
		return;
	}
	button.disabled = true;
	try {
		if (nameField.disabled) await chrome.storage.local.remove(key);
		else await chrome.storage.local.set({ [key]: { name, grant: crypto.randomUUID() } });
		await refresh();
	} catch {
		button.disabled = false;
		statusLine.textContent = "Could not save this change. Try again.";
	}
});
chrome.storage.onChanged.addListener((changes, area) => {
	if (area === "local" && key in changes) void refresh();
});
void refresh();
export {};
