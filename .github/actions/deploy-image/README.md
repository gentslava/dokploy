# Deploy a digest with Dokploy

Use this fork's action from a trusted job after pushing the image. Pin the
action to a reviewed full commit SHA. The key needs deployment.create and
deployment.read for the target service. Production also needs deployment.promote. Configure private registry
credentials on the Docker source in Dokploy.

```yaml
- uses: gentslava/dokploy/.github/actions/deploy-image@<full-commit-sha>
  id: release
  with:
    target: production
    url: ${{ vars.DOKPLOY_URL }}
    api-key: ${{ secrets.DOKPLOY_API_KEY }}
    application-id: ${{ vars.DOKPLOY_APPLICATION_ID }}
    image: ghcr.io/acme/web:sha-${{ github.sha }}@${{ steps.build.outputs.digest }}
    title: Release ${{ github.sha }}
```

Production waits for the returned `deployment-id` for up to 20 minutes. A
rollback, missing record or mismatched reference fails the step. A successful rollout saves the full image reference for future Deploy and Redeploy operations. Supply a distinct `request-id` for each release if a job
deploys multiple builds to the same application. Reuse it only for retries
of the same payload while the deployment record is retained.

For a trusted preview job use `target: preview` and
`pull-request: ${{ github.event.pull_request.number }}`. The fork's preview
endpoint returns `preview-id` and optionally `url`. Preview success means the
request was accepted. It does not confirm the rollout of a specific build.
Optional inputs `branch` and `pull-request-url` override the event defaults.
When the event repository, PR base repository and PR number match, the action
uses the PR head branch and matching GitHub URL. Otherwise it omits inferred fields.
Never expose the key to untrusted pull request code.
