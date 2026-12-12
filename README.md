# pickemetrics
NFL Pick Em Website and Data Management

## Local `clasp` Workflow

- **Push regular script updates** (triggers and editor runs always use `@HEAD`, no new deployment needed):
  ```bash
  clasp push
  ```
- **Update the Discussion Web App in place** (keeps the same Google Sites embed URL and avoids creating extra `Untitled` deployments):
  ```bash
  npm run deploy-webapp -- --id <LIVE_DEPLOYMENT_ID> -d "Update discussion board"
  ```
- **List active deployments**:
  ```bash
  npm run deployments
  ```
- **Clean up old active deployments** while protecting `@HEAD` and your live Web App deployment ID:
  ```bash
  # Preview all active deployments (read-only)
  npm run cleanup-deployments

  # Dry run keeping your live deployment ID
  npm run cleanup-deployments -- --keep <LIVE_DEPLOYMENT_ID> --dry-run

  # Archive all other active deployments
  npm run cleanup-deployments -- --keep <LIVE_DEPLOYMENT_ID>
  ```
  Tip: Set `LIVE_DEPLOYMENT_ID=<LIVE_DEPLOYMENT_ID>` in your shell environment to avoid passing `--keep` / `--id` every time. After archiving old deployments, you can delete unlinked version snapshots in one click via **Apps Script → Project History → Bulk delete versions**.

