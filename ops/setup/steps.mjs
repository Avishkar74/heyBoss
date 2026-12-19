// What the operator has to do by hand, for each group the wizard cannot do itself.
import { CLIENT_ID_KEY } from "../connect/github.mjs";

const numbered = (steps) => Object.freeze(steps.map((step, i) => `  ${i + 1}. ${step}`));

export const TIRION_STEPS = numbered([
  "Install Tirion.",
  "Sign in to the Claude plan in a terminal with `claude auth login`.",
  "Make sure `ANTHROPIC_API_KEY` is not set.",
  "Run `tirion doctor`.",
]);

export const OMEGA_STEPS = numbered([
  "Install Omega with `npm install -g @future-agi/omega`.",
  "Run `omega config` and set the backend to claude-code (it uses the same Claude sign-in).",
  "Run `omega --version`.",
]);

/** fullName is owner/repo from the git origin, or null when unknown. */
export const sonarSteps = (fullName) =>
  numbered([
    "Sign in at https://sonarcloud.io with GitHub.",
    "Choose Analyze new project and import the repository.",
    "Copy the organization key and project key into sonar-project.properties.",
    "Open My Account > Security and generate a token.",
    `Add it as the repository secret SONAR_TOKEN at https://github.com/${fullName ?? "<owner>/<repo>"}/settings/secrets/actions`,
    "Push a branch so the workflow runs.",
    "Run `node ops/cli.mjs doctor --only sonar`.",
  ]);

export const GITHUB_APP_STEPS = numbered([
  "On github.com: Settings, Developer settings, OAuth Apps, New OAuth App.",
  "Application name: any name, for example Nightshift.",
  "Homepage URL: any URL you control, for example your repository.",
  "Authorization callback URL: the same URL (the device flow never uses it).",
  "Tick Enable Device Flow, then Register application.",
  "Copy the Client ID (do not generate a client secret).",
  `Put it in .env.local as ${CLIENT_ID_KEY}=<client id>. README.md, "Register the GitHub OAuth App", has the same list.`,
]);

export const TELEGRAM_STEPS = numbered([
  "In Telegram, message @BotFather.",
  "Send /newbot and follow the questions.",
  "Copy the token.",
  "Send any message to your bot so the chat can be found.",
]);

export const SLACK_STEPS = numbered([
  "Open https://api.slack.com/apps and create an app.",
  "Under OAuth & Permissions add the scope channels:history (and groups:history for private channels).",
  "Install the app to the workspace and copy the Bot User OAuth Token.",
  "Invite the bot to the channel.",
  "Copy the channel ID from the channel details.",
]);

export const DISCORD_STEPS = numbered([
  "Open https://discord.com/developers/applications, choose your application, then Bot, then Reset Token.",
  "Invite the bot to the server with View Channel and Read Message History.",
  "Enable Developer Mode, right click the channel and copy the channel ID.",
]);
