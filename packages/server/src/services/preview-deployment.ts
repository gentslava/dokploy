import { type DbExecutor, db } from "@dokploy/server/db";
import {
	type apiCreatePreviewDeployment,
	type apiDeployPreviewFromImage,
	applications,
	deployments,
	organization,
	PREVIEW_PULL_REQUEST_IMAGE_INDEX,
	previewDeployments,
} from "@dokploy/server/db/schema";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, sql } from "drizzle-orm";
import type { z } from "zod";
import { generatePassword } from "../templates";
import { removeDirectoryCode } from "../utils/filesystem/directory";
import { authGithub } from "../utils/providers/github";
import { getRemoteDocker } from "../utils/servers/remote-docker";
import { removeTraefikConfig } from "../utils/traefik/application";
import { manageDomain, removeDomain } from "../utils/traefik/domain";
import { removeForwardAuthMiddleware } from "../utils/traefik/forward-auth";
import { findApplicationById } from "./application";
import { removeDeploymentsByPreviewDeploymentId } from "./deployment";
import { createDomain, findDomainById, updateDomainById } from "./domain";
import { findGithubById, getIssueComment } from "./github";
import { getWebServerSettings } from "./web-server-settings";

export type PreviewDeployment = typeof previewDeployments.$inferSelect;

const lookupPreviewDeployment = (previewDeploymentId: string) =>
	db.query.previewDeployments.findFirst({
		where: eq(previewDeployments.previewDeploymentId, previewDeploymentId),
		with: {
			domain: true,
			application: {
				columns: {
					applicationId: true,
					serverId: true,
					buildServerId: true,
				},
			},
		},
	});

export const findPreviewDeploymentById = async (
	previewDeploymentId: string,
) => {
	const application = await lookupPreviewDeployment(previewDeploymentId);
	if (!application) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Preview Deployment not found",
		});
	}
	return application;
};

type PreviewTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export const withPreviewDeploymentLock = <T>(
	previewDeploymentId: string,
	run: (tx: PreviewTransaction) => Promise<T>,
) =>
	db.transaction(async (tx) => {
		const [preview] = await tx
			.select({ id: previewDeployments.previewDeploymentId })
			.from(previewDeployments)
			.where(eq(previewDeployments.previewDeploymentId, previewDeploymentId))
			.for("no key update");
		if (preview) {
			return run(tx);
		}
	});

export const removePreviewDeployment = async (previewDeploymentId: string) => {
	try {
		const preview = await lookupPreviewDeployment(previewDeploymentId);
		if (!preview) return;

		const application = await findApplicationById(preview.applicationId);
		application.appName = preview.appName;
		const docker = await getRemoteDocker(application.serverId);

		const removed = await withPreviewDeploymentLock(
			previewDeploymentId,
			async (tx) => {
				try {
					await docker.getService(preview.appName).remove();
				} catch (error) {
					if (
						typeof error !== "object" ||
						error === null ||
						!("statusCode" in error) ||
						error.statusCode !== 404
					) {
						throw error;
					}
				}

				await tx
					.delete(previewDeployments)
					.where(
						eq(previewDeployments.previewDeploymentId, previewDeploymentId),
					);
				return true;
			},
		);
		if (!removed) return;

		const cleanupOperations = [
			() =>
				removeDeploymentsByPreviewDeploymentId(preview, application.serverId),
			() => removeDirectoryCode(application.appName, application.serverId),
			async () => {
				if (preview.domain) {
					await removeDomain(application, preview.domain.uniqueConfigKey);
				}
			},
			() => removeTraefikConfig(application.appName, application.serverId),
			async () => {
				if (application.buildServerId) {
					await removeDeploymentsByPreviewDeploymentId(
						preview,
						application.buildServerId,
					);
				}
			},
			async () => {
				if (application.buildServerId) {
					await removeDirectoryCode(
						application.appName,
						application.buildServerId,
					);
				}
			},
		];
		for (const operation of cleanupOperations) {
			try {
				await operation();
			} catch (error) {
				console.error(error);
			}
		}
		return preview;
	} catch (error) {
		const message =
			error instanceof Error
				? error.message
				: "Error deleting this preview deployment";
		throw new TRPCError({
			code: "BAD_REQUEST",
			message,
		});
	}
};
// testing-tesoitnmg-ddq0ul-preview-ihl44o
export const updatePreviewDeployment = async (
	previewDeploymentId: string,
	previewDeploymentData: Partial<PreviewDeployment>,
) => {
	const application = await db
		.update(previewDeployments)
		.set({
			...previewDeploymentData,
		})
		.where(eq(previewDeployments.previewDeploymentId, previewDeploymentId))
		.returning();

	return application;
};

export const findPreviewDeploymentsByApplicationId = async (
	applicationId: string,
) => {
	const deploymentsList = await db.query.previewDeployments.findMany({
		where: eq(previewDeployments.applicationId, applicationId),
		orderBy: desc(previewDeployments.createdAt),
		with: {
			deployments: {
				orderBy: desc(deployments.createdAt),
			},
			domain: true,
		},
	});
	return deploymentsList;
};

export const createPreviewDeployment = async (
	schema: z.infer<typeof apiCreatePreviewDeployment>,
) => {
	const { previewDeployment } = await insertPreviewDeployment(schema, db, true);
	return previewDeployment;
};

// Image previews write through their transaction's executor and configure
// Traefik after commit. Webhook previews configure Traefik before linking
// the domain, so a failed write can be reported on the pull request.
const insertPreviewDeployment = async (
	schema: z.infer<typeof apiCreatePreviewDeployment>,
	executor: DbExecutor,
	configureRouting = false,
) => {
	const application = await findApplicationById(schema.applicationId, executor);
	const appName = `preview-${application.appName}-${generatePassword(6)}`;

	const org = await executor.query.organization.findFirst({
		where: eq(organization.id, application.environment.project.organizationId),
	});
	const generateDomain = await generateWildcardDomain(
		application.previewWildcard || "*.sslip.io",
		appName,
		application.server?.ipAddress || "",
		org?.ownerId || "",
		executor,
	);

	// Image previews are created through the API, not by a GitHub webhook; the
	// deploy step comments on the pull request if a GitHub provider is linked.
	let pullRequestCommentId = "";
	let reportCommentError: (() => Promise<unknown>) | undefined;
	if (application.sourceType === "github") {
		if (!application.githubId) {
			throw new TRPCError({
				code: "NOT_FOUND",
				message: "Github Account not configured correctly",
			});
		}

		// `findApplicationById` redacts `githubPrivateKey` from the `github`
		// relation, so the provider must be refetched to authenticate.
		const githubProvider = await findGithubById(application.githubId);
		const octokit = authGithub(githubProvider);

		const previewUrl = `${application.previewHttps ? "https" : "http"}://${generateDomain}`;
		const runningComment = getIssueComment(
			application.name,
			"initializing",
			previewUrl,
		);

		const issue = await octokit.rest.issues.createComment({
			owner: application?.owner || "",
			repo: application?.repository || "",
			issue_number: Number.parseInt(schema.pullRequestNumber),
			body: `### Dokploy Preview Deployment\n\n${runningComment}`,
		});
		pullRequestCommentId = `${issue.data.id}`;
		reportCommentError = () =>
			octokit.rest.issues.updateComment({
				owner: application.owner || "",
				repo: application.repository || "",
				comment_id: issue.data.id,
				body: `### Dokploy Preview Deployment\n\n${getIssueComment(application.name, "error", previewUrl)}`,
			});
	}

	try {
		const previewDeployment = await executor
			.insert(previewDeployments)
			.values({
				...schema,
				appName: appName,
				pullRequestCommentId,
			})
			.returning()
			.then((value) => value[0]);

		if (!previewDeployment) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: "Error creating the preview deployment",
			});
		}

		const newDomain = await createDomain(
			{
				host: generateDomain,
				path: application.previewPath,
				port: application.previewPort,
				https: application.previewHttps,
				certificateType: application.previewCertificateType,
				customCertResolver: application.previewCustomCertResolver,
				domainType: "preview",
				previewDeploymentId: previewDeployment.previewDeploymentId,
				forwardAuthEnabled: application.previewForwardAuthEnabled,
			},
			executor,
		);

		application.appName = appName;
		if (configureRouting) await manageDomain(application, newDomain);

		await executor
			.update(previewDeployments)
			.set({
				domainId: newDomain.domainId,
			})
			.where(
				eq(
					previewDeployments.previewDeploymentId,
					previewDeployment.previewDeploymentId,
				),
			);

		if (configureRouting)
			await reconcilePreviewForwardAuth(application, newDomain);
		return { application, previewDeployment, domain: newDomain };
	} catch (error) {
		await reportCommentError?.().catch((commentError) =>
			console.error("Failed to update preview comment:", commentError),
		);
		throw error;
	}
};

type InsertedPreviewDeployment = Awaited<
	ReturnType<typeof insertPreviewDeployment>
>;

const routePreviewDeployment = async (
	application: InsertedPreviewDeployment["application"],
	domain: InsertedPreviewDeployment["domain"],
) => {
	await manageDomain(application, domain);
	await reconcilePreviewForwardAuth(application, domain);
};

const reconcilePreviewForwardAuth = async (
	application: InsertedPreviewDeployment["application"],
	domain: InsertedPreviewDeployment["domain"],
) => {
	// The SSO toggle and allowlist skip previews without a linked domain, so catch a change made while this one was being created.
	const current = await db.query.applications.findFirst({
		where: eq(applications.applicationId, application.applicationId),
		columns: {
			previewForwardAuthEnabled: true,
			ssoAllowedEmails: true,
			ssoAllowedGroups: true,
			ssoAllowedEmailDomains: true,
		},
	});
	if (current) {
		const allowlistChanged = (
			[
				"ssoAllowedEmails",
				"ssoAllowedGroups",
				"ssoAllowedEmailDomains",
			] as const
		).some(
			(key) =>
				JSON.stringify(current[key]) !== JSON.stringify(application[key]),
		);
		Object.assign(application, current);
		if (current.previewForwardAuthEnabled !== domain.forwardAuthEnabled) {
			await applyPreviewForwardAuth(
				application,
				domain.domainId,
				current.previewForwardAuthEnabled,
			);
		} else if (allowlistChanged && domain.forwardAuthEnabled) {
			await manageDomain(application, domain);
		}
	}
};

export const applyPreviewForwardAuth = async (
	previewApp: Awaited<ReturnType<typeof findApplicationById>>,
	domainId: string,
	enabled: boolean,
) => {
	await updateDomainById(domainId, { forwardAuthEnabled: enabled });
	const domain = await findDomainById(domainId);
	await manageDomain(previewApp, domain);
	if (!enabled) {
		await removeForwardAuthMiddleware(previewApp, domain.uniqueConfigKey);
	}
};

export const findPreviewDeploymentsByPullRequestId = async (
	pullRequestId: string,
) => {
	const previewDeploymentResult = await db.query.previewDeployments.findMany({
		where: eq(previewDeployments.pullRequestId, pullRequestId),
	});

	return previewDeploymentResult;
};

export const findPreviewDeploymentsByPullRequestIdForGithub = async (
	pullRequestId: string,
	githubId: string,
) => {
	const rows = await db.query.previewDeployments.findMany({
		where: eq(previewDeployments.pullRequestId, pullRequestId),
		with: { application: { columns: { githubId: true } } },
	});
	return rows.filter((row) => row.application?.githubId === githubId);
};

export const findPreviewDeploymentByApplicationId = async (
	applicationId: string,
	pullRequestId: string,
) => {
	const previewDeploymentResult = await db.query.previewDeployments.findFirst({
		where: and(
			eq(previewDeployments.applicationId, applicationId),
			eq(previewDeployments.pullRequestId, pullRequestId),
		),
	});

	return previewDeploymentResult;
};

export const findPreviewDeploymentByPullRequestNumber = async (
	applicationId: string,
	pullRequestNumber: string,
	executor: DbExecutor = db,
) => {
	return await executor.query.previewDeployments.findFirst({
		where: and(
			eq(previewDeployments.applicationId, applicationId),
			eq(previewDeployments.pullRequestNumber, pullRequestNumber),
		),
	});
};

export const getImageRepository = (image: string) => {
	const [withoutDigest = ""] = image.split("@");
	const tagSeparator = withoutDigest.lastIndexOf(":");
	// A colon before the last slash is a registry port, not a tag.
	return tagSeparator > withoutDigest.lastIndexOf("/")
		? withoutDigest.slice(0, tagSeparator)
		: withoutDigest;
};

export const upsertPreviewDeploymentFromImage = async (
	input: z.infer<typeof apiDeployPreviewFromImage>,
) => {
	const application = await findApplicationById(input.applicationId);

	if (application.sourceType !== "docker") {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message:
				"Only applications with a Docker source can deploy previews from an image",
		});
	}
	if (!application.isPreviewDeploymentsActive) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Preview deployments are disabled for this application",
		});
	}
	// The preview is pulled with the application's registry credentials, so it
	// is limited to the repository the application already runs.
	const repository = getImageRepository(application.dockerImage || "");
	if (!repository || getImageRepository(input.dockerImage) !== repository) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: `The preview image must be a tag or digest of ${repository || "the application's Docker image"}`,
		});
	}

	const { applicationId } = application;
	// Every query in the transaction goes through `tx`: a second pooled
	// connection per request could exhaust the pool when previews of many
	// applications are created at once.
	const result = await db.transaction(async (tx) => {
		await lockApplicationPreviews(tx, applicationId);

		const existing = await findPreviewDeploymentByPullRequestNumber(
			applicationId,
			input.pullRequestNumber,
			tx,
		);
		if (existing) {
			await setPreviewImage(tx, existing.previewDeploymentId, input);
			return { previewDeploymentId: existing.previewDeploymentId };
		}

		const previewLimit = application.previewLimit ?? 3;
		const previewCount = await tx.$count(
			previewDeployments,
			eq(previewDeployments.applicationId, applicationId),
		);
		if (previewCount >= previewLimit) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: `Preview deployment limit (${previewLimit}) reached for this application`,
			});
		}

		try {
			// A savepoint, so a unique violation leaves `tx` usable for the update below.
			const created = await tx.transaction((savepoint) =>
				insertPreviewDeployment(
					{
						applicationId,
						dockerImage: input.dockerImage,
						branch: input.branch || "",
						pullRequestId: "",
						pullRequestNumber: input.pullRequestNumber,
						pullRequestTitle:
							input.pullRequestTitle ||
							`Pull Request #${input.pullRequestNumber}`,
						pullRequestURL: input.pullRequestURL || "",
					},
					savepoint,
				),
			);
			return {
				previewDeploymentId: created.previewDeployment.previewDeploymentId,
				created,
			};
		} catch (error) {
			const { code, constraint_name } = getPostgresError(error);
			if (
				code !== UNIQUE_VIOLATION ||
				constraint_name !== PREVIEW_PULL_REQUEST_IMAGE_INDEX
			) {
				throw error;
			}
			// The index backs up the lock: a preview of this pull request that was
			// inserted anyway is updated like any other repeated request.
			const conflicting = await findPreviewDeploymentByPullRequestNumber(
				applicationId,
				input.pullRequestNumber,
				tx,
			);
			if (!conflicting) throw error;
			await setPreviewImage(tx, conflicting.previewDeploymentId, input);
			return { previewDeploymentId: conflicting.previewDeploymentId };
		}
	});

	// Traefik is configured once the transaction has released its connection.
	if (result.created) {
		await routePreviewDeployment(
			result.created.application,
			result.created.domain,
		);
	}
	return await findPreviewDeploymentById(result.previewDeploymentId);
};

const UNIQUE_VIOLATION = "23505";
const LOCK_NOT_AVAILABLE = "55P03";

// Drizzle wraps the postgres error in `cause`.
const getPostgresError = (
	error: unknown,
): { code?: string; constraint_name?: string } => {
	const cause = error instanceof Error ? (error.cause ?? error) : error;
	return typeof cause === "object" && cause !== null ? cause : {};
};

// Serializes image previews of an application until the transaction ends, so
// concurrent CI runs can't both miss the pull request's preview or both pass
// the preview limit.
const lockApplicationPreviews = async (
	tx: DbExecutor,
	applicationId: string,
) => {
	// A waiting request holds a pooled connection, so the wait is bounded to
	// keep a burst of requests from exhausting the pool.
	await tx.execute(sql`SET LOCAL lock_timeout = '30s'`);
	try {
		await tx.execute(
			sql`SELECT pg_advisory_xact_lock(hashtext(${`preview_deployments:${applicationId}`}))`,
		);
	} catch (error) {
		if (getPostgresError(error).code !== LOCK_NOT_AVAILABLE) throw error;
		throw new TRPCError({
			code: "CONFLICT",
			message:
				"Another preview deployment of this application is being created, try again",
		});
	}
};

const setPreviewImage = async (
	tx: DbExecutor,
	previewDeploymentId: string,
	input: z.infer<typeof apiDeployPreviewFromImage>,
) => {
	await tx
		.update(previewDeployments)
		.set({
			dockerImage: input.dockerImage,
			...(input.pullRequestTitle && {
				pullRequestTitle: input.pullRequestTitle,
			}),
			...(input.pullRequestURL && { pullRequestURL: input.pullRequestURL }),
			...(input.branch && { branch: input.branch }),
		})
		.where(eq(previewDeployments.previewDeploymentId, previewDeploymentId));
};

const generateWildcardDomain = async (
	baseDomain: string,
	appName: string,
	serverIp: string,
	_userId: string,
	executor: DbExecutor = db,
): Promise<string> => {
	if (!baseDomain.startsWith("*.")) {
		throw new Error('The base domain must start with "*."');
	}
	const hash = `${appName}`;
	if (baseDomain.includes("sslip.io")) {
		let ip = "";

		if (process.env.NODE_ENV === "development") {
			ip = "127.0.0.1";
		}

		if (serverIp) {
			ip = serverIp;
		}

		if (!ip) {
			const settings = await getWebServerSettings(executor);
			ip = settings?.serverIp || "";
		}

		const slugIp = ip.replaceAll(".", "-");
		return baseDomain.replace(
			"*",
			`${hash}${slugIp === "" ? "" : `-${slugIp}`}`,
		);
	}

	return baseDomain.replace("*", hash);
};
