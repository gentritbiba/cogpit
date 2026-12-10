export const SLACK_APPS_URL = "https://api.slack.com/apps"

/** Slack's own form for a new app, filled in for this server. */
export function slackNewAppUrl(callbackUrl: string, scopes: readonly string[]): string {
  const manifest = {
    display_information: { name: "Cogpit" },
    oauth_config: { redirect_urls: [callbackUrl], scopes: { user: scopes } },
    settings: { org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false, is_mcp_enabled: true },
  }
  return `${SLACK_APPS_URL}?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(manifest))}`
}
