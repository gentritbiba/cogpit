const SERVICES = [
  "gmailmcp",
  "drivemcp",
  "docsmcp",
  "sheetsmcp",
  "slidesmcp",
  "calendarmcp",
  "tasksmcp",
  "people",
  "analyticsdata",
  "analyticsadmin",
  "searchconsole",
  "gmail",
  "drive",
  "docs",
  "sheets",
  "slides",
  "calendar-json",
].map((name) => `${name}.googleapis.com`)

export const GOOGLE_AUTH_URL = "https://console.cloud.google.com/auth/overview"
export const GOOGLE_CLIENTS_URL = "https://console.cloud.google.com/auth/clients"
export const GOOGLE_ENABLE_URL = `https://console.cloud.google.com/flows/enableapi?apiid=${SERVICES.join(",")}`
export const GOOGLE_ENABLE_COMMAND = `gcloud services enable ${SERVICES.join(" ")}`
