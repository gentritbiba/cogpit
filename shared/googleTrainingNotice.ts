import { allDescriptors } from "./session/agent-descriptors"

/**
 * What Cogpit tells a person signing in to Google with Cogpit's own app, whose
 * data Google forbids being used to train AI models: where each agent that gets
 * connections lets them turn that off.
 */
export function googleTrainingNotice(): string {
  const settings = allDescriptors()
    .filter((descriptor) => descriptor.capabilities.connections && descriptor.modelTraining !== null)
    .map((descriptor) => descriptor.modelTraining)
    .join("; ")
  return `What an agent reads from your Google account goes to your AI provider as part of the chat. Make sure it isn't used to train their models${settings && `: ${settings}`}.`
}
