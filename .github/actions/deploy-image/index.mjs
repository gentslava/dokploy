import { appendFileSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const env = process.env;
const input = (name) => env[`INPUT_${name.toUpperCase()}`] || "";
function output(name, value) {
	if (typeof value !== "string" || !value || /[\r\n]/.test(value))
		throw new Error("Invalid " + name);
	appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
}
async function run() {
	const base = new URL(input("url"));
	if (
		base.protocol !== "https:" ||
		base.pathname !== "/" ||
		base.username ||
		base.password ||
		base.search ||
		base.hash
	)
		throw new Error("Expected the HTTPS origin of the Dokploy panel");
	const key = input("api-key");
	const applicationId = input("application-id");
	const dockerImage = input("image");
	const title = input("title") || undefined;
	if (
		!key ||
		!applicationId ||
		!/^[a-z0-9][\w.:/-]*@sha256:[a-f0-9]{64}$/.test(dockerImage)
	)
		throw new Error("Missing inputs or invalid digest-pinned image");
	async function api(path, body) {
		const response = await fetch(new URL("/api/" + path, base), {
			method: body ? "POST" : "GET",
			headers: { "x-api-key": key, "content-type": "application/json" },
			body: body && JSON.stringify(body),
			redirect: "error",
			signal: AbortSignal.timeout(30000),
		});
		if (!response.ok) throw new Error("Dokploy HTTP " + response.status);
		return response.json();
	}
	if (input("target") === "preview") {
		const pullRequestNumber = input("pull-request");
		if (!/^[1-9]\d*$/.test(pullRequestNumber))
			throw new Error("Preview requires a pull request number");
		let branch = input("branch") || undefined;
		let pullRequestURL = input("pull-request-url") || undefined;
		if (
			env.GITHUB_EVENT_PATH &&
			env.GITHUB_REPOSITORY &&
			(!branch || !pullRequestURL)
		) {
			const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
			const pr = event.pull_request;
			const repository = env.GITHUB_REPOSITORY.toLowerCase();
			if (
				String(pr?.number) === pullRequestNumber &&
				event.repository?.full_name?.toLowerCase() === repository &&
				pr.base?.repo?.full_name?.toLowerCase() === repository
			) {
				branch ||= pr.head?.ref;
				const expected =
					(env.GITHUB_SERVER_URL || "https://github.com") +
					"/" +
					env.GITHUB_REPOSITORY +
					"/pull/" +
					pullRequestNumber;
				if (pr.html_url?.toLowerCase() === expected.toLowerCase())
					pullRequestURL ||= pr.html_url;
			}
		}
		if (pullRequestURL && new URL(pullRequestURL).protocol !== "https:")
			throw new Error("Expected an HTTPS pull request URL");
		const preview = await api("previewDeployment.deployFromImage", {
			applicationId,
			dockerImage,
			pullRequestNumber,
			pullRequestTitle: title,
			branch,
			pullRequestURL,
		});
		output("preview-id", preview.previewDeploymentId);
		if (preview.url) output("url", preview.url);
		console.log(
			"Preview submitted. This endpoint does not report a per-build rollout result.",
		);
		return;
	}
	if (input("target") !== "production" || input("pull-request"))
		throw new Error(
			"Expected production without a PR number, or preview with one",
		);
	const requestId =
		input("request-id") ||
		[
			env.GITHUB_REPOSITORY_ID,
			env.GITHUB_RUN_ID,
			env.GITHUB_RUN_ATTEMPT,
			env.GITHUB_JOB,
		].join("-");
	const release = await api("application.deployFromImage", {
		applicationId,
		dockerImage,
		requestId,
		title,
	});
	if (release.dockerImage !== dockerImage)
		throw new Error("Unexpected deployment image");
	output("deployment-id", release.deploymentId);
	const deadline = Date.now() + 20 * 60_000;
	while (Date.now() < deadline) {
		const rows = await api(
			"deployment.all?" + new URLSearchParams({ applicationId }),
		);
		const row = rows.find((item) => item.deploymentId === release.deploymentId);
		if (
			!row ||
			row.applicationId !== applicationId ||
			row.description?.split("\n")[0] !== "Image: " + dockerImage
		)
			throw new Error("Deployment missing or image mismatch");
		if (row.status === "done") {
			console.log("Rollout completed");
			return;
		}
		if (row.status !== "running")
			throw new Error(
				["rollback_completed", "rollback_paused"].includes(row.errorMessage)
					? row.errorMessage
					: "Deployment failed or cancelled",
			);
		await delay(5000);
	}
	throw new Error("Timed out waiting for the rollout");
}
run().catch((error) => {
	console.error(error.message);
	process.exitCode = 1;
});
